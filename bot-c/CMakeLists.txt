cmake_minimum_required(VERSION 3.16)
project(fracital_bot_c C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)

enable_testing()

find_package(Threads REQUIRED)
find_package(CURL REQUIRED)
find_package(OpenSSL REQUIRED)
find_package(PostgreSQL QUIET)

# holyWisp headers (holywisp/app.h): default to the sibling checkout, falling
# back to $HOLYWISP_INCLUDE_DIR / a nearby checkout when that is absent.
set(_hw_inc_default "")
foreach(_cand
        "$ENV{HOLYWISP_INCLUDE_DIR}"
        "${CMAKE_CURRENT_SOURCE_DIR}/../../holyWisp/include"
        "${CMAKE_CURRENT_SOURCE_DIR}/../holyWisp/include"
        "/home/user/src/holyWisp/include")
    if(_cand AND EXISTS "${_cand}/holywisp/app.h")
        get_filename_component(_hw_inc_default "${_cand}" ABSOLUTE)
        break()
    endif()
endforeach()
set(HOLYWISP_INCLUDE_DIR "${_hw_inc_default}"
    CACHE PATH "Path to holyWisp include directory (must contain holywisp/app.h)")
if(NOT EXISTS "${HOLYWISP_INCLUDE_DIR}/holywisp/app.h")
    message(FATAL_ERROR "HOLYWISP_INCLUDE_DIR='${HOLYWISP_INCLUDE_DIR}' does not contain holywisp/app.h; "
                        "pass -DHOLYWISP_INCLUDE_DIR=/path/to/holyWisp/include")
endif()

# Concord (Discord WebSocket shard gateway). Auto-enabled ONLY when the static
# library is present; otherwise the plugin builds with FB_WITH_CONCORD=0 and only
# the WebSocket gateway is disabled (REST helpers and all HTTP routes still work).
set(CONCORD_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/concord")
set(CONCORD_LIB "${CONCORD_DIR}/lib/libdiscord.a")
if(EXISTS "${CONCORD_LIB}")
    set(_fb_concord_default 1)
else()
    set(_fb_concord_default 0)
endif()
set(FB_WITH_CONCORD ${_fb_concord_default} CACHE STRING "Link Concord (1) or disable the WS gateway (0)")
if(FB_WITH_CONCORD AND NOT EXISTS "${CONCORD_LIB}")
    message(FATAL_ERROR "FB_WITH_CONCORD=1 but ${CONCORD_LIB} does not exist")
endif()
message(STATUS "fracital bot: FB_WITH_CONCORD=${FB_WITH_CONCORD}")

option(FB_SANITIZE "Build bot-c with ASan+UBSan" OFF)
if(FB_SANITIZE)
    add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer)
    add_link_options(-fsanitize=address,undefined)
endif()

set(FB_COMMON_CFLAGS -std=c11 -Wall -Wextra -Werror -fPIC)

# ---- Persistent Gateway Host Plugin (libhw_fracital_bot.so) ----------------

add_library(hw_fracital_bot SHARED
    src/host/cmd_sync.c
    src/host/hmr_loader.c
    src/host/holt_bridge.c
    src/host/concord_gateway.c
    src/host/pg_pool.c
    src/host/hw_plugin.c
)

set_target_properties(hw_fracital_bot PROPERTIES
    OUTPUT_NAME "hw_fracital_bot"
)

target_compile_options(hw_fracital_bot PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(hw_fracital_bot
    PUBLIC
        "${CMAKE_CURRENT_SOURCE_DIR}/include"
        "${HOLYWISP_INCLUDE_DIR}"
)
if(FB_WITH_CONCORD)
    target_compile_definitions(hw_fracital_bot PRIVATE FB_WITH_CONCORD=1)
    target_include_directories(hw_fracital_bot PRIVATE
        "${CONCORD_DIR}/include"
        "${CONCORD_DIR}/core"
        "${CONCORD_DIR}/gencodecs")
    target_link_libraries(hw_fracital_bot PRIVATE "${CONCORD_LIB}")
endif()

target_link_libraries(hw_fracital_bot
    PRIVATE
        CURL::libcurl
        OpenSSL::Crypto
        Threads::Threads
        ${CMAKE_DL_LIBS}
)
if(PostgreSQL_FOUND)
    target_compile_definitions(hw_fracital_bot PRIVATE FB_WITH_LIBPQ=1)
    target_include_directories(hw_fracital_bot PRIVATE ${PostgreSQL_INCLUDE_DIRS})
    target_link_libraries(hw_fracital_bot PRIVATE ${PostgreSQL_LIBRARIES})
endif()

# ---- Hot-Reloadable Feature Module (libfracital_bot_features.so) -----------

add_library(fracital_bot_features SHARED
    src/module/domain_core.c
    src/module/domain_cmd.c
    src/module/links_cmd.c
    src/module/verify_mod.c
    src/module/accounts_auth.c
    src/module/browser_auth.c
    src/module/discord_sync.c
    src/module/fracital_api.c
    src/module/fracital_account_data.c
    src/module/fracital_store.c
    src/module/fracital_admin.c
    src/module/fracital_social.c
    src/module/fracital_db_extras.c
    src/module/fracital_music_catalog.c
    src/module/fracital_music_stream.c
    src/module/fracital_legal.c
    src/module/fracital_discord_bot.c
    src/module/oauth_providers.c
    src/module/filter_cmd.c
    src/module/feature_entry.c
)

set_target_properties(fracital_bot_features PROPERTIES
    OUTPUT_NAME "fracital_bot_features"
)

target_compile_options(fracital_bot_features PRIVATE ${FB_COMMON_CFLAGS})

target_include_directories(fracital_bot_features
    PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/include"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/module"
        "${HOLYWISP_INCLUDE_DIR}"
)

target_link_libraries(fracital_bot_features
    PRIVATE
        OpenSSL::SSL
        OpenSSL::Crypto
        CURL::libcurl
        Threads::Threads
        m
)

# ---- Standalone Daemon Runner (fracital-botd) ------------------------------

add_executable(fracital-botd
    src/host/main_daemon.c
)

target_compile_options(fracital-botd PRIVATE ${FB_COMMON_CFLAGS})
target_link_libraries(fracital-botd
    PRIVATE
        hw_fracital_bot
        Threads::Threads
        ${CMAKE_DL_LIBS}
)

# ---- Test Mock Feature Modules (mock_feature_v1.so, mock_feature_v2.so) ----

add_library(mock_feature_v1 SHARED tests/mock_feature_v1.c)
set_target_properties(mock_feature_v1 PROPERTIES PREFIX "" OUTPUT_NAME "mock_feature_v1")
target_compile_options(mock_feature_v1 PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(mock_feature_v1 PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${HOLYWISP_INCLUDE_DIR}"
)

add_library(mock_feature_v2 SHARED tests/mock_feature_v2.c)
set_target_properties(mock_feature_v2 PROPERTIES PREFIX "" OUTPUT_NAME "mock_feature_v2")
target_compile_options(mock_feature_v2 PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(mock_feature_v2 PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${HOLYWISP_INCLUDE_DIR}"
)

# ---- CTest Unit & Live Integration Tests -----------------------------------

add_executable(test_domain_bulk
    tests/test_domain_bulk.c
    src/module/domain_core.c
)
target_compile_options(test_domain_bulk PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(test_domain_bulk PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${HOLYWISP_INCLUDE_DIR}"
)
target_link_libraries(test_domain_bulk PRIVATE Threads::Threads)
add_test(NAME test_domain_bulk COMMAND test_domain_bulk)

add_executable(test_hmr_live
    tests/test_hmr_live.c
)
target_compile_options(test_hmr_live PRIVATE ${FB_COMMON_CFLAGS})
target_compile_definitions(test_hmr_live PRIVATE
    FB_TEST_MOCK_V1_PATH="$<TARGET_FILE:mock_feature_v1>"
    FB_TEST_MOCK_V2_PATH="$<TARGET_FILE:mock_feature_v2>"
    FB_TEST_REAL_FEATURES_PATH="$<TARGET_FILE:fracital_bot_features>"
)
target_link_libraries(test_hmr_live PRIVATE
    hw_fracital_bot
    Threads::Threads
    ${CMAKE_DL_LIBS}
)
add_dependencies(test_hmr_live mock_feature_v1 mock_feature_v2 fracital_bot_features)
add_test(NAME test_hmr_live COMMAND test_hmr_live)

add_executable(test_sharding_and_bridge
    tests/test_sharding_and_bridge.c
)
target_compile_options(test_sharding_and_bridge PRIVATE ${FB_COMMON_CFLAGS})
target_link_libraries(test_sharding_and_bridge PRIVATE
    hw_fracital_bot
    Threads::Threads
    ${CMAKE_DL_LIBS}
)
add_test(NAME test_sharding_and_bridge COMMAND test_sharding_and_bridge)

add_executable(test_accounts_and_sync
    tests/test_accounts_and_sync.c
)
target_compile_options(test_accounts_and_sync PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(test_accounts_and_sync PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/module"
    "${HOLYWISP_INCLUDE_DIR}"
)
target_link_libraries(test_accounts_and_sync PRIVATE
    fracital_bot_features
    OpenSSL::SSL
    OpenSSL::Crypto
    Threads::Threads
)
add_test(NAME test_accounts_and_sync COMMAND test_accounts_and_sync)

add_executable(test_fracital_api
    tests/test_fracital_api.c
)
target_compile_options(test_fracital_api PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(test_fracital_api PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/module"
    "${HOLYWISP_INCLUDE_DIR}"
)
target_link_libraries(test_fracital_api PRIVATE
    fracital_bot_features
    OpenSSL::SSL
    OpenSSL::Crypto
    Threads::Threads
)
add_test(NAME test_fracital_api COMMAND test_fracital_api)

add_executable(test_browser_auth
    tests/test_browser_auth.c
)
target_compile_options(test_browser_auth PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(test_browser_auth PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/module"
    "${HOLYWISP_INCLUDE_DIR}"
)
target_link_libraries(test_browser_auth PRIVATE
    fracital_bot_features
    OpenSSL::SSL
    OpenSSL::Crypto
    Threads::Threads
)
add_test(NAME test_browser_auth COMMAND test_browser_auth)

add_executable(test_store_admin_social
    tests/test_store_admin_social.c
)
target_compile_options(test_store_admin_social PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(test_store_admin_social PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/module"
    "${HOLYWISP_INCLUDE_DIR}"
)
target_link_libraries(test_store_admin_social PRIVATE
    fracital_bot_features
    OpenSSL::SSL
    OpenSSL::Crypto
    Threads::Threads
)
add_test(NAME test_store_admin_social COMMAND test_store_admin_social)

add_executable(test_music
    tests/test_music.c
)
target_compile_options(test_music PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(test_music PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/module"
    "${HOLYWISP_INCLUDE_DIR}"
)
target_link_libraries(test_music PRIVATE
    fracital_bot_features
    OpenSSL::SSL
    OpenSSL::Crypto
    Threads::Threads
)
add_test(NAME test_music COMMAND test_music)

add_executable(test_discord_bot
    tests/test_discord_bot.c
)
target_compile_options(test_discord_bot PRIVATE ${FB_COMMON_CFLAGS})
target_include_directories(test_discord_bot PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/module"
    "${HOLYWISP_INCLUDE_DIR}"
)
target_link_libraries(test_discord_bot PRIVATE
    fracital_bot_features
    OpenSSL::SSL
    OpenSSL::Crypto
    Threads::Threads
)
add_test(NAME test_discord_bot COMMAND test_discord_bot)
