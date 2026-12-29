cmake_minimum_required(VERSION 3.18.1)
project(viture_luma_jni LANGUAGES CXX)

add_library(viture_glasses SHARED IMPORTED)
set_target_properties(viture_glasses PROPERTIES
    IMPORTED_LOCATION "${VITURE_SDK_DIR}/android/${ANDROID_ABI}/libglasses.so")

add_library(viture_luma_jni SHARED viture_luma_jni.cpp)
target_include_directories(viture_luma_jni PRIVATE "${VITURE_SDK_DIR}/include")
target_link_options(viture_luma_jni PRIVATE "-Wl,-z,max-page-size=16384")
target_link_libraries(viture_luma_jni viture_glasses)
