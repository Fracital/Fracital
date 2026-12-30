/*
 * pg_pool.c - Dedicated libpq Postgres connection pool for libhw_fracital_bot.so.
 *
 * holyWisp shares a single host->pg pool across co-hosted plugins (bound to
 * HOLYWISP_PG_DSN, which points at fg_api_beta on edge). Opening Fracital's
 * own libpq pool from DATABASE_URL (+ DATABASE_CA) isolates Fracital's queries
 * onto the fracital database while implementing the exact hw_app_pg_pool ABI.
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef FB_WITH_LIBPQ
#include <libpq-fe.h>

#define FB_PG_POOL_MAX_CONNS 16

typedef struct fb_pg_slot {
	PGconn *conn;
	int in_use;
} fb_pg_slot;

struct fb_pg_pool {
	char dsn[1024];
	int max_conns;
	pthread_mutex_t mu;
	fb_pg_slot slots[FB_PG_POOL_MAX_CONNS];
	hw_app_pg_ops ops;
	hw_app_pg_pool hw;
};

static void build_effective_dsn(const char *raw_dsn, const char *ca_path,
                                char *out, size_t out_cap) {
	if (!raw_dsn || !out || out_cap == 0) return;
	int is_uri = (strncmp(raw_dsn, "postgres://", 11) == 0 ||
	              strncmp(raw_dsn, "postgresql://", 13) == 0);
	int has_sslmode = (strstr(raw_dsn, "sslmode=") != NULL);
	int has_timeout = (strstr(raw_dsn, "connect_timeout=") != NULL);

	size_t pos = (size_t)snprintf(out, out_cap, "%s", raw_dsn);
	if (pos >= out_cap) pos = out_cap - 1;

	int has_q = (strchr(out, '?') != NULL);
	if (!has_sslmode && ca_path && ca_path[0]) {
		if (is_uri) {
			pos += (size_t)snprintf(out + pos, out_cap - pos,
			                        "%csslmode=verify-full&sslrootcert=%s",
			                        has_q ? '&' : '?', ca_path);
			has_q = 1;
		} else {
			pos += (size_t)snprintf(out + pos, out_cap - pos,
			                        " sslmode=verify-full sslrootcert=%s", ca_path);
		}
		if (pos >= out_cap) pos = out_cap - 1;
	}

	if (!has_timeout) {
		if (is_uri) {
			pos += (size_t)snprintf(out + pos, out_cap - pos, "%cconnect_timeout=3", has_q ? '&' : '?');
			has_q = 1;
		} else {
			pos += (size_t)snprintf(out + pos, out_cap - pos, " connect_timeout=3");
		}
		if (pos >= out_cap) pos = out_cap - 1;
	}

	if (strstr(raw_dsn, "statement_timeout") == NULL) {
		if (is_uri) {
			(void)snprintf(out + pos, out_cap - pos,
			               "%coptions=-c%%20statement_timeout%%3D3000", has_q ? '&' : '?');
		} else {
			(void)snprintf(out + pos, out_cap - pos,
			               " options='-c statement_timeout=3000'");
		}
	}
}

static int pool_acquire(fb_pg_pool *p, PGconn **conn_out) {
	pthread_mutex_lock(&p->mu);
	int slot = -1;
	for (int i = 0; i < p->max_conns; i++) {
		if (!p->slots[i].in_use) {
			p->slots[i].in_use = 1;
			slot = i;
			break;
		}
	}
	PGconn *conn = (slot >= 0) ? p->slots[slot].conn : NULL;
	pthread_mutex_unlock(&p->mu);

	if (slot < 0) return -1;

	if (!conn) {
		conn = PQconnectdb(p->dsn);
		if (!conn || PQstatus(conn) != CONNECTION_OK) {
			if (conn) PQfinish(conn);
			pthread_mutex_lock(&p->mu);
			p->slots[slot].conn = NULL;
			p->slots[slot].in_use = 0;
			pthread_mutex_unlock(&p->mu);
			return -1;
		}
		pthread_mutex_lock(&p->mu);
		p->slots[slot].conn = conn;
		pthread_mutex_unlock(&p->mu);
	} else if (PQstatus(conn) != CONNECTION_OK) {
		PQreset(conn);
		if (PQstatus(conn) != CONNECTION_OK) {
			PQfinish(conn);
			pthread_mutex_lock(&p->mu);
			p->slots[slot].conn = NULL;
			p->slots[slot].in_use = 0;
			pthread_mutex_unlock(&p->mu);
			return -1;
		}
	}

	*conn_out = conn;
	return slot;
}

static void pool_release(fb_pg_pool *p, int slot, int drop) {
	if (slot < 0 || slot >= p->max_conns) return;
	pthread_mutex_lock(&p->mu);
	if (drop && p->slots[slot].conn) {
		PQfinish(p->slots[slot].conn);
		p->slots[slot].conn = NULL;
	}
	p->slots[slot].in_use = 0;
	pthread_mutex_unlock(&p->mu);
}

static int pool_exec_params(void *impl, const char *sql, int nparams,
                            const char *const *params, hw_app_pg_result *out) {
	fb_pg_pool *p = (fb_pg_pool *)impl;
	if (!p || !sql || !out) return -1;
	memset(out, 0, sizeof(*out));

	PGconn *conn = NULL;
	int slot = pool_acquire(p, &conn);
	if (slot < 0 || !conn) {
		snprintf(out->err, sizeof(out->err), "postgres pool exhausted or connection failed");
		return -1;
	}

	PGresult *res = PQexecParams(conn, sql, nparams, NULL, params, NULL, NULL, 0);
	ExecStatusType st = res ? PQresultStatus(res) : PGRES_FATAL_ERROR;

	/* Retry once if the server closed an idle connection. */
	if (st == PGRES_FATAL_ERROR && PQstatus(conn) != CONNECTION_OK) {
		if (res) PQclear(res);
		PQreset(conn);
		if (PQstatus(conn) == CONNECTION_OK) {
			res = PQexecParams(conn, sql, nparams, NULL, params, NULL, NULL, 0);
			st = res ? PQresultStatus(res) : PGRES_FATAL_ERROR;
		} else {
			res = NULL;
			st = PGRES_FATAL_ERROR;
		}
	}

	if (!res || (st != PGRES_TUPLES_OK && st != PGRES_COMMAND_OK)) {
		const char *msg = res ? PQresultErrorMessage(res) : PQerrorMessage(conn);
		snprintf(out->err, sizeof(out->err), "%s", (msg && msg[0]) ? msg : "postgres query failed");
		int broken = (PQstatus(conn) != CONNECTION_OK);
		if (res) PQclear(res);
		pool_release(p, slot, broken);
		return -1;
	}

	if (st == PGRES_TUPLES_OK) {
		int nrows = PQntuples(res);
		int ncols = PQnfields(res);
		out->col_count = (ncols > 0) ? (size_t)ncols : 0;
		if (nrows > 0 && ncols > 0) {
			out->rows = calloc((size_t)nrows, sizeof(hw_app_pg_row));
			if (!out->rows) {
				PQclear(res);
				pool_release(p, slot, 0);
				snprintf(out->err, sizeof(out->err), "out of memory");
				return -1;
			}
			out->row_count = (size_t)nrows;
			for (int r = 0; r < nrows; r++) {
				out->rows[r].cols = calloc((size_t)ncols, sizeof(char *));
				if (!out->rows[r].cols) {
					for (int k = 0; k < r; k++) {
						for (int c = 0; c < ncols; c++) free(out->rows[k].cols[c]);
						free(out->rows[k].cols);
					}
					free(out->rows);
					out->rows = NULL;
					out->row_count = 0;
					out->col_count = 0;
					PQclear(res);
					pool_release(p, slot, 0);
					snprintf(out->err, sizeof(out->err), "out of memory");
					return -1;
				}
				out->rows[r].col_count = (size_t)ncols;
				for (int c = 0; c < ncols; c++) {
					if (!PQgetisnull(res, r, c)) {
						const char *v = PQgetvalue(res, r, c);
						out->rows[r].cols[c] = v ? strdup(v) : NULL;
					}
				}
			}
		}
	}

	PQclear(res);
	pool_release(p, slot, 0);
	return 0;
}

fb_pg_pool *fb_pg_pool_create(const char *dsn, const char *ca_path, int max_conns,
                              char *err, size_t err_cap) {
	if (!dsn || !dsn[0]) {
		if (err && err_cap > 0) snprintf(err, err_cap, "empty postgres DSN");
		return NULL;
	}
	fb_pg_pool *p = calloc(1, sizeof(*p));
	if (!p) {
		if (err && err_cap > 0) snprintf(err, err_cap, "out of memory");
		return NULL;
	}
	if (max_conns <= 0) max_conns = 8;
	if (max_conns > FB_PG_POOL_MAX_CONNS) max_conns = FB_PG_POOL_MAX_CONNS;
	p->max_conns = max_conns;
	build_effective_dsn(dsn, ca_path, p->dsn, sizeof(p->dsn));
	pthread_mutex_init(&p->mu, NULL);
	p->ops.exec_params = pool_exec_params;
	p->hw.impl = p;
	p->hw.ops = &p->ops;

	/* Eagerly test one connection so startup logs show misconfiguration immediately. */
	PGconn *probe = PQconnectdb(p->dsn);
	if (!probe || PQstatus(probe) != CONNECTION_OK) {
		if (err && err_cap > 0) {
			const char *m = probe ? PQerrorMessage(probe) : "PQconnectdb failed";
			snprintf(err, err_cap, "%s", (m && m[0]) ? m : "postgres connection failed");
		}
		if (probe) PQfinish(probe);
		/* Keep pool alive for lazy reconnect on transient DB startup races. */
	} else {
		p->slots[0].conn = probe;
	}
	return p;
}

hw_app_pg_pool *fb_pg_pool_as_hw(fb_pg_pool *pool) {
	return pool ? &pool->hw : NULL;
}

void fb_pg_pool_destroy(fb_pg_pool *pool) {
	if (!pool) return;
	pthread_mutex_lock(&pool->mu);
	for (int i = 0; i < pool->max_conns; i++) {
		if (pool->slots[i].conn) {
			PQfinish(pool->slots[i].conn);
			pool->slots[i].conn = NULL;
		}
	}
	pthread_mutex_unlock(&pool->mu);
	pthread_mutex_destroy(&pool->mu);
	free(pool);
}

#else

struct fb_pg_pool {
	int unused;
};

fb_pg_pool *fb_pg_pool_create(const char *dsn, const char *ca_path, int max_conns,
                              char *err, size_t err_cap) {
	(void)dsn;
	(void)ca_path;
	(void)max_conns;
	if (err && err_cap > 0) snprintf(err, err_cap, "libpq support not compiled in");
	return NULL;
}

hw_app_pg_pool *fb_pg_pool_as_hw(fb_pg_pool *pool) {
	(void)pool;
	return NULL;
}

void fb_pg_pool_destroy(fb_pg_pool *pool) {
	free(pool);
}

#endif
