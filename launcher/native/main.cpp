// 原生启动器（Win/Linux 同一份源码）：定位包目录 -> 包内 Node -> launcher/launcher.mjs
// Win 构建: zig c++ -target x86_64-windows-gnu -O2 -std=c++17 -o Muse2API.exe main.cpp -static
//           或 MSVC: cl /O2 /EHsc main.cpp /Fe:Muse2API.exe
// Linux 构建: g++ -O2 -std=c++17 -o Muse2API main.cpp
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>
#ifdef _WIN32
#include <windows.h>
#else
#include <limits.h>
#include <unistd.h>
#endif

static std::string exe_dir() {
#ifdef _WIN32
    char buf[MAX_PATH];
    DWORD n = GetModuleFileNameA(nullptr, buf, MAX_PATH);
    std::string p(buf, n);
    auto pos = p.find_last_of("\\/");
    return pos == std::string::npos ? "." : p.substr(0, pos);
#else
    char buf[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
    if (n <= 0) return ".";
    buf[n] = 0;
    std::string p(buf);
    auto pos = p.find_last_of('/');
    return pos == std::string::npos ? "." : p.substr(0, pos);
#endif
}

static bool exists(const std::string& p) {
#ifdef _WIN32
    return GetFileAttributesA(p.c_str()) != INVALID_FILE_ATTRIBUTES;
#else
    return access(p.c_str(), F_OK) == 0;
#endif
}

int main(int argc, char** argv) {
    std::string root = exe_dir();
    std::string sep =
#ifdef _WIN32
        "\\";
#else
        "/";
#endif
    std::vector<std::string> nodes = {
        root + sep + "runtime" + sep + "node" + sep +
#ifdef _WIN32
            "node.exe",
#else
            "bin" + sep + "node",
#endif
        root + sep + "runtime" + sep + "node" + sep + "node",
    };
    std::string node;
    for (auto& c : nodes) if (exists(c)) { node = c; break; }
    if (node.empty()) {
        std::fprintf(stderr, "未找到包内 Node（runtime/node），绿色包不完整。\n");
        return 1;
    }
    std::string script = root + sep + "launcher" + sep + "launcher.mjs";
    std::vector<std::string> args = {node, script};
    for (int i = 1; i < argc; i++) args.push_back(argv[i]);

#ifdef _WIN32
    std::string cmd;
    for (auto& a : args) { if (!cmd.empty()) cmd += ' '; cmd += '"' + a + '"'; }
    STARTUPINFOA si{}; si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    if (!CreateProcessA(nullptr, cmd.data(), nullptr, nullptr, FALSE, 0,
                        nullptr, root.c_str(), &si, &pi)) {
        std::fprintf(stderr, "启动失败，错误码 %lu\n", GetLastError());
        return 1;
    }
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 0; GetExitCodeProcess(pi.hProcess, &code);
    return (int)code;
#else
    if (chdir(root.c_str()) != 0) return 1;
    std::vector<char*> cargs;
    for (auto& a : args) cargs.push_back(a.data());
    cargs.push_back(nullptr);
    execv(node.c_str(), cargs.data());
    std::perror("exec node");
    return 1;
#endif
}
