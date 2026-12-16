/*
 * main_daemon.c - Optional thin standalone daemon (fracital-botd) wrapping the
 * hw_app_module_v1() Discord gateway host plugin.
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t g_stop = 0;
static volatile sig_atomic_t g_reload = 0;

static void on_sigterm(int sig) {
	(void)sig;
	g_stop = 1;
}

static void on_sighup(int sig) {
	(void)sig;
	g_reload = 1;
}

static uint64_t daemon_now_ms(void *ud) {
	(void)ud;
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

static int64_t daemon_wall_sec(void *ud) {
	(void)ud;
	return (int64_t)time(NULL);
}

/* Provided by hw_plugin.c */
const hw_app_module *hw_app_module_v1(void);

int main(int argc, char **argv) {
	struct sigaction sa_term;
	memset(&sa_term, 0, sizeof(sa_term));
	sa_term.sa_handler = on_sigterm;
	sigaction(SIGINT, &sa_term, NULL);
	sigaction(SIGTERM, &sa_term, NULL);

	struct sigaction sa_hup;
	memset(&sa_hup, 0, sizeof(sa_hup));
	sa_hup.sa_handler = on_sighup;
	sigaction(SIGHUP, &sa_hup, NULL);

	const hw_app_module *mod = hw_app_module_v1();
	if (!mod || !mod->init) {
		fprintf(stderr, "fracital-botd: failed to load hw_app_module_v1\n");
		return 1;
	}

	hw_app_host_ctx host;
	memset(&host, 0, sizeof(host));
	host.abi_version = HW_APP_ABI_VERSION;
	host.now_ms = daemon_now_ms;
	host.wall_sec = daemon_wall_sec;
	host.arg = (argc > 1) ? argv[1] : NULL;

	char err[256] = {0};
	void *state = mod->init(&host, err, sizeof(err));
	if (!state) {
		fprintf(stderr, "fracital-botd: init failed: %s\n", err[0] ? err : "unknown");
		return 1;
	}

	fprintf(stderr, "fracital-botd: running module '%s' (pid %ld)\n",
	        mod->name, (long)getpid());

	while (!g_stop) {
		if (g_reload) {
			g_reload = 0;
			char rerr[256] = {0};
			if (mod->on_reload && mod->on_reload(state, rerr, sizeof(rerr)) != 0) {
				fprintf(stderr, "fracital-botd: reload failed: %s\n", rerr);
			}
		}
		struct timespec ts = { .tv_sec = 0, .tv_nsec = 200000000L };
		nanosleep(&ts, NULL);
	}

	fprintf(stderr, "fracital-botd: shutting down\n");
	if (mod->destroy) {
		mod->destroy(state);
	}
	return 0;
}
