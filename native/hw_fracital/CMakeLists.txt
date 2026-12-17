cmake_minimum_required(VERSION 3.20)
project(hw_fracital C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)

option(FRACITAL_SANITIZE "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
set(HOLYWISP_INCLUDE_DIR "/home/dev/src/holyWisp/include" CACHE PATH "Path to holyWisp include directory")

find_package(OpenSSL REQUIRED)

add_compile_options(-Wall -Wextra -Werror -Wshadow -Wformat=2 -Wno-unused-parameter)

if(FRACITAL_SANITIZE)
    add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer -O1 -g)
    add_link_options(-fsanitize=address,undefined -fno-omit-frame-pointer)
else()
    add_compile_options(-O3)
endif()

add_library(hw_fracital_obj OBJECT
    src/hw_fracital.c
)
set_property(TARGET hw_fracital_obj PROPERTY POSITION_INDEPENDENT_CODE ON)
target_include_directories(hw_fracital_obj PUBLIC
    ${CMAKE_CURRENT_SOURCE_DIR}/include
    ${HOLYWISP_INCLUDE_DIR}
)
target_link_libraries(hw_fracital_obj PUBLIC OpenSSL::Crypto)

add_library(hw_fracital_static STATIC $<TARGET_OBJECTS:hw_fracital_obj>)
set_target_properties(hw_fracital_static PROPERTIES OUTPUT_NAME hw_fracital)
target_link_libraries(hw_fracital_static PUBLIC OpenSSL::Crypto)

add_library(hw_fracital SHARED $<TARGET_OBJECTS:hw_fracital_obj>)
set_target_properties(hw_fracital PROPERTIES
    OUTPUT_NAME hw_fracital
    C_VISIBILITY_PRESET hidden
)
target_link_libraries(hw_fracital PRIVATE OpenSSL::Crypto)

enable_testing()

add_executable(test_hw_fracital tests/test_hw_fracital.c)
target_include_directories(test_hw_fracital PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/include
    ${HOLYWISP_INCLUDE_DIR}
)
target_link_libraries(test_hw_fracital PRIVATE hw_fracital_static OpenSSL::Crypto dl)
add_test(NAME hw_fracital_suite COMMAND test_hw_fracital $<TARGET_FILE:hw_fracital>)
