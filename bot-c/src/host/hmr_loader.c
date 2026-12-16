/*
 * hmr_loader.c - Linux inotify + versioned dlopen Hot-Module-Reload loader.
 *
 * Watches libfracital_bot_features.so for IN_CLOSE_WRITE | IN_MOVED_TO,
 * copies it to a versioned .rev<N>.so path (bypassing glibc dlopen path
 * caching), loads with RTLD_NOW | RTLD_LOCAL, drains in-flight calls under
 * pthread_rwlock_t, hands off JSON state via export_state -> init, and
 * unloads the previous revision without dropping the Discord gateway.
 */
#define _POSIX_C_SOURCE 200809L

#include "bot_host.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <stdalign.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

#define FB_HMR_STATE_BUF_CAP (64 * 1024)

struct fb_hmr_loader {
	pthread_rwlock_t rwlock;
	pthread_mutex_t reload_mu;

	char so_path[PATH_MAX];
	char watch_dir[PATH_MAX];
	char so_basename[256];
	char tmp_dir[PATH_MAX];

	const fb_host_api *host_api;
	fb_hmr_reloaded_fn on_reloaded;
	void *on_reloaded_ud;

	void *dl_handle;
	const fb_feature_module *mod;
	void *mod_state;
	uint64_t revision;
	char rev_copy_path[PATH_MAX];

	int inotify_fd;
	int watch_wd;
	int wake_fd;
	int watcher_running;
	pthread_t watcher_thread;
};

static void set_err(char *err, size_t err_cap, const char *msg) {
	if (err && err_cap > 0) {
		snprintf(err, err_cap, "%s", msg ? msg : "unknown error");
	}
}

static void split_path(const char *path, char *dir_out, size_t dir_cap,
                       char *base_out, size_t base_cap) {
	const char *slash = strrchr(path, '/');
	if (!slash) {
		snprintf(dir_out, dir_cap, ".");
		snprintf(base_out, base_cap, "%.*s", (int)(base_cap - 1), path);
		return;
	}
	if (slash == path) {
		snprintf(dir_out, dir_cap, "/");
	} else {
		size_t dlen = (size_t)(slash - path);
		if (dlen >= dir_cap) {
			dlen = dir_cap - 1;
		}
		memcpy(dir_out, path, dlen);
		dir_out[dlen] = '\0';
	}
	snprintf(base_out, base_cap, "%s", slash + 1);
}

static int copy_file_atomic(const char *src_path, const char *dst_path, char *err, size_t err_cap) {
	int in_fd = open(src_path, O_RDONLY);
	if (in_fd < 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "open(%s) failed: %s", src_path, strerror(errno));
		}
		return -1;
	}

	char tmp_path[PATH_MAX];
	int tn = snprintf(tmp_path, sizeof(tmp_path), "%s.tmp", dst_path);
	if (tn < 0 || (size_t)tn >= sizeof(tmp_path)) {
		close(in_fd);
		set_err(err, err_cap, "temp path too long");
		return -1;
	}

	int out_fd = open(tmp_path, O_WRONLY | O_CREAT | O_TRUNC, 0755);
	if (out_fd < 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "open(%s) failed: %s", tmp_path, strerror(errno));
		}
		close(in_fd);
		return -1;
	}

	uint8_t buf[32768];
	ssize_t nread;
	while ((nread = read(in_fd, buf, sizeof(buf))) > 0) {
		ssize_t off = 0;
		while (off < nread) {
			ssize_t nw = write(out_fd, buf + off, (size_t)(nread - off));
			if (nw < 0) {
				if (errno == EINTR) {
					continue;
				}
				if (err && err_cap > 0) {
					snprintf(err, err_cap, "write(%s) failed: %s", tmp_path, strerror(errno));
				}
				close(in_fd);
				close(out_fd);
				unlink(tmp_path);
				return -1;
			}
			off += nw;
		}
	}
	if (nread < 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "read(%s) failed: %s", src_path, strerror(errno));
		}
		close(in_fd);
		close(out_fd);
		unlink(tmp_path);
		return -1;
	}

	close(in_fd);
	if (close(out_fd) != 0) {
		unlink(tmp_path);
		set_err(err, err_cap, "close() failed while copying feature module");
		return -1;
	}

	if (rename(tmp_path, dst_path) != 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "rename(%s -> %s) failed: %s", tmp_path, dst_path, strerror(errno));
		}
		unlink(tmp_path);
		return -1;
	}
	return 0;
}

int fb_hmr_reload_now(fb_hmr_loader *loader, char *err, size_t err_cap) {
	if (!loader) {
		set_err(err, err_cap, "NULL loader");
		return -1;
	}

	pthread_mutex_lock(&loader->reload_mu);

	uint64_t next_rev = loader->revision + 1;
	char rev_path[PATH_MAX];
	int rn = snprintf(rev_path, sizeof(rev_path), "%s/%s.rev%llu.so",
	                  loader->tmp_dir, loader->so_basename, (unsigned long long)next_rev);
	if (rn < 0 || (size_t)rn >= sizeof(rev_path)) {
		pthread_mutex_unlock(&loader->reload_mu);
		set_err(err, err_cap, "versioned module path too long");
		return -1;
	}

	if (copy_file_atomic(loader->so_path, rev_path, err, err_cap) != 0) {
		pthread_mutex_unlock(&loader->reload_mu);
		return -1;
	}

	void *new_handle = dlopen(rev_path, RTLD_NOW | RTLD_LOCAL);
	if (!new_handle) {
		const char *dlerr = dlerror();
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "dlopen(%s) failed: %s", rev_path, dlerr ? dlerr : "unknown");
		}
		unlink(rev_path);
		pthread_mutex_unlock(&loader->reload_mu);
		return -1;
	}

	dlerror();
	void *sym = dlsym(new_handle, "fracital_bot_feature_v1");
	if (!sym) {
		dlerror();
		sym = dlsym(new_handle, "fb_feature_module_v1");
	}
	if (!sym) {
		const char *dlerr = dlerror();
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "dlsym(fracital_bot_feature_v1 / fb_feature_module_v1) failed: %s",
			         dlerr ? dlerr : "missing symbol");
		}
		dlclose(new_handle);
		unlink(rev_path);
		pthread_mutex_unlock(&loader->reload_mu);
		return -1;
	}

	fb_feature_entry_fn entry_fn;
	memcpy(&entry_fn, &sym, sizeof(entry_fn));
	const fb_feature_module *new_mod = entry_fn();
	if (!new_mod || new_mod->abi_version != FRACITAL_BOT_ABI_VERSION || !new_mod->init) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "invalid feature module ABI (got %u, want %u)",
			         new_mod ? new_mod->abi_version : 0U, FRACITAL_BOT_ABI_VERSION);
		}
		dlclose(new_handle);
		unlink(rev_path);
		pthread_mutex_unlock(&loader->reload_mu);
		return -1;
	}

	char *state_buf = calloc(1, FB_HMR_STATE_BUF_CAP);
	if (!state_buf) {
		dlclose(new_handle);
		unlink(rev_path);
		pthread_mutex_unlock(&loader->reload_mu);
		set_err(err, err_cap, "out of memory allocating state handoff buffer");
		return -1;
	}

	/* Acquire write lock to drain all active requests before state handoff and swap. */
	pthread_rwlock_wrlock(&loader->rwlock);

	const char *prev_state_json = NULL;
	if (loader->mod && loader->mod->export_state && loader->mod_state) {
		int exported = loader->mod->export_state(loader->mod_state, state_buf, FB_HMR_STATE_BUF_CAP);
		if (exported > 0) {
			prev_state_json = state_buf;
		}
	}

	char init_err[256] = {0};
	void *new_state = new_mod->init(loader->host_api, prev_state_json, init_err, sizeof(init_err));
	if (!new_state) {
		pthread_rwlock_unlock(&loader->rwlock);
		free(state_buf);
		dlclose(new_handle);
		unlink(rev_path);
		pthread_mutex_unlock(&loader->reload_mu);
		set_err(err, err_cap, init_err[0] ? init_err : "feature module init() returned NULL");
		return -1;
	}

	void *old_handle = loader->dl_handle;
	const fb_feature_module *old_mod = loader->mod;
	void *old_state = loader->mod_state;
	char old_rev_path[PATH_MAX];
	memcpy(old_rev_path, loader->rev_copy_path, sizeof(old_rev_path));

	loader->dl_handle = new_handle;
	loader->mod = new_mod;
	loader->mod_state = new_state;
	loader->revision = next_rev;
	snprintf(loader->rev_copy_path, sizeof(loader->rev_copy_path), "%s", rev_path);

	char *manifest_copy = NULL;
	if (new_mod->commands_manifest_json) {
		const char *m = new_mod->commands_manifest_json(new_state);
		if (m && m[0] != '\0') {
			manifest_copy = strdup(m);
		}
	}

	pthread_rwlock_unlock(&loader->rwlock);
	free(state_buf);

	/* Tear down old revision outside the write lock. */
	if (old_mod && old_mod->destroy && old_state) {
		old_mod->destroy(old_state);
	}
	if (old_handle) {
		dlclose(old_handle);
	}
	if (old_rev_path[0] != '\0') {
		unlink(old_rev_path);
	}

	if (loader->on_reloaded) {
		loader->on_reloaded(loader->on_reloaded_ud, next_rev, manifest_copy);
	}
	free(manifest_copy);

	pthread_mutex_unlock(&loader->reload_mu);
	return 0;
}

static void *watcher_loop(void *arg) {
	fb_hmr_loader *loader = (fb_hmr_loader *)arg;
	struct pollfd fds[2];
	fds[0].fd = loader->inotify_fd;
	fds[0].events = POLLIN;
	fds[1].fd = loader->wake_fd;
	fds[1].events = POLLIN;

	alignas(struct inotify_event) char ev_buf[4096];

	for (;;) {
		int prc = poll(fds, 2, -1);
		if (prc < 0) {
			if (errno == EINTR) {
				continue;
			}
			break;
		}
		if (fds[1].revents & POLLIN) {
			uint64_t val = 0;
			(void)read(loader->wake_fd, &val, sizeof(val));
			break;
		}
		if (fds[0].revents & POLLIN) {
			int should_reload = 0;
			ssize_t n = read(loader->inotify_fd, ev_buf, sizeof(ev_buf));
			if (n > 0) {
				ssize_t off = 0;
				while (off < n) {
					const struct inotify_event *ev = (const struct inotify_event *)(ev_buf + off);
					if (ev->len > 0 && strcmp(ev->name, loader->so_basename) == 0) {
						if (ev->mask & (IN_CLOSE_WRITE | IN_MOVED_TO)) {
							should_reload = 1;
						}
					}
					off += (ssize_t)(sizeof(struct inotify_event) + ev->len);
				}
			}
			if (should_reload) {
				char rerr[256] = {0};
				int rc = fb_hmr_reload_now(loader, rerr, sizeof(rerr));
				if (loader->host_api && loader->host_api->log_msg) {
					if (rc == 0) {
						loader->host_api->log_msg(loader->host_api->host_ud, 1,
						                          "hmr reloaded %s (rev %llu)",
						                          loader->so_path,
						                          (unsigned long long)loader->revision);
					} else {
						loader->host_api->log_msg(loader->host_api->host_ud, 3,
						                          "hmr reload failed for %s: %s",
						                          loader->so_path, rerr);
					}
				}
			}
		}
	}
	return NULL;
}

fb_hmr_loader *fb_hmr_create(const fb_hmr_cfg *cfg, char *err, size_t err_cap) {
	if (!cfg || !cfg->so_path || cfg->so_path[0] == '\0') {
		set_err(err, err_cap, "so_path is required for fb_hmr_create");
		return NULL;
	}

	fb_hmr_loader *loader = calloc(1, sizeof(*loader));
	if (!loader) {
		set_err(err, err_cap, "out of memory allocating fb_hmr_loader");
		return NULL;
	}

	if (pthread_rwlock_init(&loader->rwlock, NULL) != 0) {
		free(loader);
		set_err(err, err_cap, "pthread_rwlock_init failed");
		return NULL;
	}
	if (pthread_mutex_init(&loader->reload_mu, NULL) != 0) {
		pthread_rwlock_destroy(&loader->rwlock);
		free(loader);
		set_err(err, err_cap, "pthread_mutex_init failed");
		return NULL;
	}

	loader->inotify_fd = -1;
	loader->watch_wd = -1;
	loader->wake_fd = -1;

	snprintf(loader->so_path, sizeof(loader->so_path), "%s", cfg->so_path);
	split_path(loader->so_path, loader->watch_dir, sizeof(loader->watch_dir),
	           loader->so_basename, sizeof(loader->so_basename));
	if (cfg->tmp_dir && cfg->tmp_dir[0] != '\0') {
		snprintf(loader->tmp_dir, sizeof(loader->tmp_dir), "%s", cfg->tmp_dir);
	} else {
		snprintf(loader->tmp_dir, sizeof(loader->tmp_dir), "%s", loader->watch_dir);
	}

	loader->host_api = cfg->host_api;
	loader->on_reloaded = cfg->on_reloaded;
	loader->on_reloaded_ud = cfg->on_reloaded_ud;

	/* Attempt initial load if the .so already exists on disk. */
	struct stat st;
	if (stat(loader->so_path, &st) == 0) {
		if (fb_hmr_reload_now(loader, err, err_cap) != 0) {
			fb_hmr_destroy(loader);
			return NULL;
		}
	}

	return loader;
}

int fb_hmr_start_watcher(fb_hmr_loader *loader, char *err, size_t err_cap) {
	if (!loader) {
		set_err(err, err_cap, "NULL loader");
		return -1;
	}
	if (loader->watcher_running) {
		return 0;
	}

	loader->inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
	if (loader->inotify_fd < 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "inotify_init1 failed: %s", strerror(errno));
		}
		return -1;
	}

	loader->watch_wd = inotify_add_watch(loader->inotify_fd, loader->watch_dir,
	                                     IN_CLOSE_WRITE | IN_MOVED_TO);
	if (loader->watch_wd < 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "inotify_add_watch(%s) failed: %s",
			         loader->watch_dir, strerror(errno));
		}
		close(loader->inotify_fd);
		loader->inotify_fd = -1;
		return -1;
	}

	loader->wake_fd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
	if (loader->wake_fd < 0) {
		if (err && err_cap > 0) {
			snprintf(err, err_cap, "eventfd failed: %s", strerror(errno));
		}
		close(loader->inotify_fd);
		loader->inotify_fd = -1;
		loader->watch_wd = -1;
		return -1;
	}

	if (pthread_create(&loader->watcher_thread, NULL, watcher_loop, loader) != 0) {
		set_err(err, err_cap, "pthread_create for hmr watcher failed");
		close(loader->wake_fd);
		close(loader->inotify_fd);
		loader->wake_fd = -1;
		loader->inotify_fd = -1;
		loader->watch_wd = -1;
		return -1;
	}

	loader->watcher_running = 1;
	return 0;
}

void fb_hmr_stop_watcher(fb_hmr_loader *loader) {
	if (!loader || !loader->watcher_running) {
		return;
	}
	uint64_t one = 1;
	(void)write(loader->wake_fd, &one, sizeof(one));
	pthread_join(loader->watcher_thread, NULL);
	loader->watcher_running = 0;

	if (loader->wake_fd >= 0) {
		close(loader->wake_fd);
		loader->wake_fd = -1;
	}
	if (loader->inotify_fd >= 0) {
		close(loader->inotify_fd);
		loader->inotify_fd = -1;
	}
	loader->watch_wd = -1;
}

int fb_hmr_on_interaction(fb_hmr_loader *loader, const fb_interaction *ix, fb_reply *out_reply) {
	if (!loader || !ix || !out_reply) {
		return -1;
	}
	pthread_rwlock_rdlock(&loader->rwlock);
	int rc = -1;
	if (loader->mod && loader->mod->on_interaction && loader->mod_state) {
		rc = loader->mod->on_interaction(loader->mod_state, ix, out_reply);
	}
	pthread_rwlock_unlock(&loader->rwlock);
	return rc;
}

int fb_hmr_on_http(fb_hmr_loader *loader, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!loader || !req || !resp) {
		return -1;
	}
	pthread_rwlock_rdlock(&loader->rwlock);
	int rc = 0;
	if (loader->mod && loader->mod->on_http && loader->mod_state) {
		rc = loader->mod->on_http(loader->mod_state, req, resp);
	}
	pthread_rwlock_unlock(&loader->rwlock);
	return rc;
}

int fb_hmr_allow_domain(fb_hmr_loader *loader, const char *domain) {
	if (!loader || !domain) {
		return -1;
	}
	pthread_rwlock_rdlock(&loader->rwlock);
	int rc = -1;
	if (loader->mod && loader->mod->allow_domain && loader->mod_state) {
		rc = loader->mod->allow_domain(loader->mod_state, domain);
	}
	pthread_rwlock_unlock(&loader->rwlock);
	return rc;
}

int fb_hmr_get_manifest(fb_hmr_loader *loader, char *buf, size_t cap) {
	if (!loader || !buf || cap == 0) {
		return -1;
	}
	buf[0] = '\0';
	pthread_rwlock_rdlock(&loader->rwlock);
	int rc = -1;
	if (loader->mod && loader->mod->commands_manifest_json && loader->mod_state) {
		const char *m = loader->mod->commands_manifest_json(loader->mod_state);
		if (m) {
			int n = snprintf(buf, cap, "%s", m);
			rc = (n >= 0 && (size_t)n < cap) ? n : -1;
		}
	}
	pthread_rwlock_unlock(&loader->rwlock);
	return rc;
}

uint64_t fb_hmr_revision(const fb_hmr_loader *loader) {
	if (!loader) {
		return 0;
	}
	return loader->revision;
}

void fb_hmr_destroy(fb_hmr_loader *loader) {
	if (!loader) {
		return;
	}
	fb_hmr_stop_watcher(loader);

	pthread_rwlock_wrlock(&loader->rwlock);
	if (loader->mod && loader->mod->destroy && loader->mod_state) {
		loader->mod->destroy(loader->mod_state);
	}
	if (loader->dl_handle) {
		dlclose(loader->dl_handle);
	}
	if (loader->rev_copy_path[0] != '\0') {
		unlink(loader->rev_copy_path);
	}
	loader->mod = NULL;
	loader->mod_state = NULL;
	loader->dl_handle = NULL;
	pthread_rwlock_unlock(&loader->rwlock);

	pthread_mutex_destroy(&loader->reload_mu);
	pthread_rwlock_destroy(&loader->rwlock);
	free(loader);
}
