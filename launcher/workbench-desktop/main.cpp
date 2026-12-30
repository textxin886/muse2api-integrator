// Muse2API 工作台桌面版（Windows 单机壳，Win32 + WebView2，单文件 exe）
//
// 定位：绿色包根目录双击即开的商业化入口。壳本身不含业务：
//   1) 定位包目录（exe 同目录，含 shell/ + runtime/python 嵌入式 Python）
//   2) 若 127.0.0.1:18610 已有工作台在跑则直接复用（不重复起服务、关窗不杀它）
//   3) 否则用包内 pythonw 无黑窗拉起 launcher/launcher.py --no-browser，
//      子进程进 Job Object，壳退出/崩溃时整棵进程树一起收尾，不留僵尸服务
//   4) 轮询 /api/health 就绪后，WebView2 全窗打开本地工作台；
//      启动中显示暗色启动页，失败给人话原因 + 打开日志/重试按钮
//   5) 关窗默认收进系统托盘（服务继续跑，API 客户端不断线），托盘菜单可真退出
//   6) 后台检查 GitHub Release 新版，有新版在状态栏提示，点开走工作台一键更新
//
// WebView2Loader.dll 构建时嵌入 exe（fetch_webview2_loader.py 生成
// webview2_loader_bytes.h，运行时释放到 data/ 再加载），不打包 Chromium，
// 用系统 Edge WebView2 运行时（Win10/11 基本自带）；无运行时时回退系统浏览器打开。
// COM 调用沿用上号器验证过的 vtable 索引法，不依赖 WebView2 SDK 头文件。
//
// 命令行：--port 18610  --root <包目录>  --url <远程工作台地址，只开窗不起服务>
//         --no-tray（关窗即退出并停服务）  --force-dark（网页强制深色，实验）
// 构建：python build_exe.py（zig 交叉编译或 MSVC，见 README.md）
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <objbase.h>
#include <shellapi.h>
#include <winhttp.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <functional>
#include <string>
#include <thread>
#include <atomic>
#include <cstdio>
#include <cmath>
#include <cstring>
#include <vector>

#ifndef WORKBENCH_VERSION
#define WORKBENCH_VERSION "0.2.0"
#endif
#define WB_WIDE2(x) L##x
#define WB_WIDE(x) WB_WIDE2(x)
#define WORKBENCH_VERSION_W WB_WIDE(WORKBENCH_VERSION)

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "shell32.lib")

// ------------------------------------------------------------------ 全局状态
static HWND g_wnd = nullptr;
static HINSTANCE g_hi = nullptr;
static int g_dpi = 96;
static std::string g_root;                 // 包目录（UTF-8）
static int g_port = 18610;
static std::string g_url;                  // 工作台地址
static bool g_remote = false;              // --url 远程模式
static bool g_noTray = false;
static bool g_forceDark = false;
static std::atomic<bool> g_owned{false};   // 服务是不是本壳拉起的
static std::atomic<bool> g_ready{false};
static std::atomic<int> g_generation{0};   // 重启代次，旧监控线程自动失效
static HANDLE g_job = nullptr;
static PROCESS_INFORMATION g_child{};
static std::wstring g_status = L"正在启动…";
static std::wstring g_updateHint;          // 有新版时状态栏追加
static bool g_trayAdded = false;
static bool g_trayHintShown = false;
static int g_spin = 0;

#define WM_APP_READY   (WM_APP + 1)
#define WM_APP_FAIL    (WM_APP + 2)
#define WM_APP_STATUS  (WM_APP + 3)
#define WM_APP_TRAY    (WM_APP + 4)
#define WM_APP_SHOW    (WM_APP + 5)
#define WM_APP_UPDATE  (WM_APP + 6)
#define ID_BTN_BROWSER 101
#define ID_BTN_RESTART 102
#define ID_BTN_LOG     103
#define ID_BTN_UPDATE  104
#define ID_TRAY_OPEN   201
#define ID_TRAY_BROWSER 202
#define ID_TRAY_RESTART 203
#define ID_TRAY_EXIT   204

static const COLORREF kBg = RGB(0x0D, 0x11, 0x1C);
static const COLORREF kBar = RGB(0x13, 0x18, 0x28);
static const COLORREF kText = RGB(0xE6, 0xEA, 0xF2);
static const COLORREF kMuted = RGB(0x93, 0xA1, 0xB8);
static const COLORREF kAccent = RGB(0xF5, 0xB7, 0x31);
static const COLORREF kBtn = RGB(0x1E, 0x27, 0x3D);
static const COLORREF kBtnHot = RGB(0x2A, 0x36, 0x54);

// ------------------------------------------------------------------ 编码/路径
static std::wstring u8w(const std::string& s) {
    if (s.empty()) return L"";
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
    std::wstring w(n - 1, 0);
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, &w[0], n);
    return w;
}
static std::string wu8(const std::wstring& w) {
    if (w.empty()) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, nullptr, 0, nullptr, nullptr);
    std::string s(n - 1, 0);
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), -1, &s[0], n, nullptr, nullptr);
    return s;
}
static std::string exeDir() {
    wchar_t buf[MAX_PATH];
    GetModuleFileNameW(nullptr, buf, MAX_PATH);
    std::wstring w(buf);
    size_t pos = w.find_last_of(L"\\/");
    return wu8(pos == std::wstring::npos ? L"." : w.substr(0, pos));
}
static bool exists(const std::string& p) {
    return GetFileAttributesW(u8w(p).c_str()) != INVALID_FILE_ATTRIBUTES;
}
static void ensureDir(const std::string& path) {
    std::string cur;
    for (size_t i = 0; i <= path.size(); i++) {
        if (i == path.size() || path[i] == '\\' || path[i] == '/') {
            if (cur.size() > 2) CreateDirectoryW(u8w(cur).c_str(), nullptr);
            if (i < path.size()) cur += '\\';
        } else cur += path[i];
    }
}
static std::string localAppDir() {
    wchar_t buf[MAX_PATH];
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", buf, MAX_PATH);
    if (n > 0 && n < MAX_PATH) return wu8(std::wstring(buf)) + "\\Muse2API工作台";
    return exeDir();
}
// 包目录可写才把 WebView2 数据/loader 放包内（绿色便携）；只读安装目录回退 LOCALAPPDATA
static std::string stateDir() {
    std::string d = g_root + "\\data";
    ensureDir(d);
    std::string probe = d + "\\.write-probe";
    FILE* f = _wfopen(u8w(probe).c_str(), L"wb");
    if (f) { fclose(f); DeleteFileW(u8w(probe).c_str()); return d; }
    d = localAppDir();
    ensureDir(d);
    return d;
}
static std::string logPath() { return g_root + "\\logs\\workbench-desktop.log"; }
static void setStatus(const std::wstring& s) {
    auto* p = new std::wstring(s);
    PostMessageW(g_wnd, WM_APP_STATUS, 0, (LPARAM)p);
}
static int scale(int v) { return MulDiv(v, g_dpi, 96); }

// ------------------------------------------------------------------ 健康检查
static bool httpHealth(int port, int timeoutMs = 800) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, 0);
    if (s == INVALID_SOCKET) return false;
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons((u_short)port);
    inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
    DWORD to = (DWORD)timeoutMs;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&to, sizeof(to));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (char*)&to, sizeof(to));
    bool ok = false;
    if (connect(s, (sockaddr*)&a, sizeof(a)) == 0) {
        std::string req = "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                          "Connection: close\r\n\r\n";
        send(s, req.c_str(), (int)req.size(), 0);
        char buf[2048];
        int n = recv(s, buf, sizeof(buf) - 1, 0);
        if (n > 0) {
            buf[n] = 0;
            ok = std::string(buf).find(" 200") != std::string::npos &&
                 std::string(buf).find("\"shell\"") != std::string::npos;
        }
    }
    closesocket(s);
    return ok;
}

// ------------------------------------------------------------------ 服务进程
static std::string findPython() {
    const char* cands[] = {"\\runtime\\python\\pythonw.exe",   // 无黑窗优先
                           "\\runtime\\python\\python.exe"};
    for (auto c : cands)
        if (exists(g_root + c)) return g_root + c;
    return "";
}

static bool spawnServer(std::wstring& err) {
    std::string py = findPython();
    if (py.empty()) {
        err = L"没找到包内 Python（runtime\\python）。\n"
              L"桌面版 exe 要放在绿色包根目录里运行，单独一个 exe 没有服务本体。\n"
              L"请下载 muse2api-green-windows.zip 解压后，把本 exe 放回包根目录再双击。";
        return false;
    }
    if (!exists(g_root + "\\launcher\\launcher.py")) {
        err = L"包目录不完整：缺 launcher\\launcher.py。\n"
              L"请重新解压绿色包，或确认 exe 放在包根目录（和 shell、runtime 同级）。";
        return false;
    }
    ensureDir(g_root + "\\logs");
    // 子进程输出进日志文件（无黑窗也要能排查；管理密钥首次生成也记在这里）
    SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
    HANDLE log = CreateFileW(u8w(logPath()).c_str(), FILE_APPEND_DATA,
                             FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                             OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    std::wstring cmd = L"\"" + u8w(py) + L"\" \"" + u8w(g_root) +
                       L"\\launcher\\launcher.py\" --no-browser --port " +
                       std::to_wstring(g_port);
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdOutput = log;
    si.hStdError = log;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    if (!CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, TRUE,
                        CREATE_NO_WINDOW | CREATE_SUSPENDED, nullptr,
                        u8w(g_root).c_str(), &si, &g_child)) {
        err = L"启动服务进程失败（错误码 " + std::to_wstring(GetLastError()) +
              L"）。\n请打开日志查看，或确认杀毒软件没有拦截包内 Python。";
        if (log != INVALID_HANDLE_VALUE) CloseHandle(log);
        return false;
    }
    if (log != INVALID_HANDLE_VALUE) CloseHandle(log);
    // Job Object：壳退出/被杀时整棵树（launcher + uvicorn）一起结束
    if (!g_job) {
        g_job = CreateJobObjectW(nullptr, nullptr);
        if (g_job) {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION j{};
            j.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(g_job, JobObjectExtendedLimitInformation,
                                    &j, sizeof(j));
        }
    }
    if (g_job) AssignProcessToJobObject(g_job, g_child.hProcess);
    ResumeThread(g_child.hThread);
    g_owned = true;
    return true;
}

static void stopServer() {
    if (g_job) TerminateJobObject(g_job, 0);
    else if (g_child.hProcess) TerminateProcess(g_child.hProcess, 0);
    if (g_child.hProcess) {
        WaitForSingleObject(g_child.hProcess, 5000);
        CloseHandle(g_child.hProcess);
        CloseHandle(g_child.hThread);
        g_child = {};
    }
    g_owned = false;
}

// 启动/重启：后台线程等健康，就绪或失败回主线程
static void startServerAsync() {
    int gen = ++g_generation;
    g_ready = false;
    setStatus(L"正在启动本地服务…（首次运行要下载内核，可能等一两分钟）");
    std::thread([gen]() {
        if (httpHealth(g_port)) {  // 已有服务在跑：复用，不接管生杀
            if (gen == g_generation) {
                g_owned = false;
                PostMessageW(g_wnd, WM_APP_READY, 1, 0);
            }
            return;
        }
        std::wstring err;
        if (!spawnServer(err)) {
            if (gen == g_generation) {
                auto* p = new std::wstring(err);
                PostMessageW(g_wnd, WM_APP_FAIL, 0, (LPARAM)p);
            }
            return;
        }
        for (int i = 0; i < 360; i++) {  // 最多等 180 秒（首跑下载内核）
            if (gen != g_generation) return;
            if (httpHealth(g_port)) {
                PostMessageW(g_wnd, WM_APP_READY, 0, 0);
                // 就绪后继续盯子进程：意外退出要让用户知道，而不是对着死页面
                HANDLE h = g_child.hProcess;
                if (h) {
                    WaitForSingleObject(h, INFINITE);
                    if (gen == g_generation && g_owned) {
                        auto* p = new std::wstring(
                            L"本地服务已退出（可能被杀毒拦截或端口冲突）。\n"
                            L"点「重启服务」再试，或打开日志看原因。");
                        PostMessageW(g_wnd, WM_APP_FAIL, 0, (LPARAM)p);
                    }
                }
                return;
            }
            if (g_child.hProcess &&
                WaitForSingleObject(g_child.hProcess, 0) == WAIT_OBJECT_0) {
                if (gen == g_generation) {
                    auto* p = new std::wstring(
                        L"服务启动后马上退出了。\n"
                        L"常见原因：端口 " + std::to_wstring(g_port) +
                        L" 被占用、包文件不完整、杀毒拦截。\n"
                        L"打开日志（logs\\workbench-desktop.log）看最后一行报错。");
                    PostMessageW(g_wnd, WM_APP_FAIL, 0, (LPARAM)p);
                }
                return;
            }
            if (i == 30) setStatus(L"还在启动…首次运行在下载内核，请稍等（不要关窗）");
            Sleep(500);
        }
        if (gen == g_generation) {
            auto* p = new std::wstring(
                L"等了 3 分钟服务还没就绪。\n"
                L"请打开日志看卡在哪一步；网络不通时首次下载内核会一直重试。");
            PostMessageW(g_wnd, WM_APP_FAIL, 0, (LPARAM)p);
        }
    }).detach();
}

// ------------------------------------------------------------------ 更新检查
static std::vector<int> verTuple(const std::string& v) {
    std::vector<int> out;
    std::string cur;
    for (char c : v + ".") {
        if (c == '.') { out.push_back(cur.empty() ? 0 : atoi(cur.c_str())); cur.clear(); }
        else if (isdigit((unsigned char)c)) cur += c;
    }
    while (out.size() < 3) out.push_back(0);
    return out;
}
static void checkUpdateAsync() {
    std::thread([]() {
        HINTERNET ses = WinHttpOpen(L"muse2api-workbench/" WORKBENCH_VERSION_W,
                                    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                                    WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        if (!ses) return;
        WinHttpSetTimeouts(ses, 5000, 5000, 8000, 8000);
        HINTERNET con = WinHttpConnect(ses, L"api.github.com",
                                       INTERNET_DEFAULT_HTTPS_PORT, 0);
        HINTERNET req = con ? WinHttpOpenRequest(
            con, L"GET", L"/repos/textxin886/muse2api-integrator/releases/latest",
            nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
            WINHTTP_FLAG_SECURE) : nullptr;
        std::string body;
        if (req && WinHttpSendRequest(req, L"Accept: application/vnd.github+json\r\n",
                                      (DWORD)-1, nullptr, 0, 0, 0) &&
            WinHttpReceiveResponse(req, nullptr)) {
            char buf[8192];
            DWORD got = 0;
            while (WinHttpReadData(req, buf, sizeof(buf), &got) && got > 0) {
                body.append(buf, got);
                if (body.size() > 1 << 20) break;
            }
        }
        if (req) WinHttpCloseHandle(req);
        if (con) WinHttpCloseHandle(con);
        WinHttpCloseHandle(ses);
        size_t p = body.find("\"tag_name\"");
        if (p == std::string::npos) return;
        p = body.find('"', body.find(':', p) + 1);
        size_t q = body.find('"', p + 1);
        if (p == std::string::npos || q == std::string::npos) return;
        std::string latest = body.substr(p + 1, q - p - 1);
        if (!latest.empty() && latest[0] == 'v') latest = latest.substr(1);
        if (verTuple(latest) > verTuple(WORKBENCH_VERSION)) {
            auto* s = new std::wstring(u8w("有新版 v" + latest + "（当前 v" +
                                           WORKBENCH_VERSION "），点「更新」"));
            PostMessageW(g_wnd, WM_APP_UPDATE, 0, (LPARAM)s);
        }
    }).detach();
}

// ------------------------------------------------------------------ WebView2
// vtable 索引沿用上号器验证值（官方 WebView2.idl 顺序，IUnknown 占 0..2）：
//   Environment::CreateCoreWebView2Controller = 3
//   Controller::put_IsVisible=4, put_Bounds=6, Close=24, get_CoreWebView2=25
//   WebView::get_Settings=3, get_Source=4, Navigate=5, Reload=31
//   Settings::put_IsStatusBarEnabled=10, put_AreDevToolsEnabled=12
#if defined(__has_include)
#  if __has_include("webview2_loader_bytes.h")
#    include "webview2_loader_bytes.h"
#    define HAVE_EMBEDDED_WV2_LOADER 1
#  endif
#endif

static void* g_wvEnv = nullptr;
static void* g_wvController = nullptr;
static void* g_wvView = nullptr;
static const GUID IID_IUnknown_ = {0x00000000,0x0000,0x0000,{0xC0,0x00,0x00,0x00,0x00,0x00,0x00,0x46}};
static const GUID IID_EnvDone = {0x4E8A3389,0xC9D8,0x4BD2,{0xB6,0xB5,0x12,0x4F,0xEE,0x6C,0xC1,0x4D}};
static const GUID IID_CtrlDone = {0x6C4819F3,0xC9B7,0x4260,{0x81,0x27,0xC9,0xF5,0xBD,0xE7,0xF6,0x8C}};
static const GUID IID_EnvOptions = {0x2FDE08A8,0x1E9A,0x4766,{0x8C,0x05,0x95,0xA9,0xCE,0xB9,0xD1,0xC5}};

template <typename Fn>
static Fn vfn(void* obj, int idx) {
    return reinterpret_cast<Fn>((*reinterpret_cast<void***>(obj))[idx]);
}
static ULONG comRelease(void* obj) {
    return obj ? vfn<ULONG(STDMETHODCALLTYPE*)(void*)>(obj, 2)(obj) : 0;
}

struct WvHandler {
    const void* vtbl;
    LONG ref = 1;
    GUID iid;
    std::function<HRESULT(HRESULT, void*)> cb;
    static HRESULT STDMETHODCALLTYPE QI(WvHandler* s, const GUID& iid, void** out) {
        if (!out) return E_POINTER;
        if (IsEqualGUID(iid, IID_IUnknown_) || IsEqualGUID(iid, s->iid)) {
            *out = s; InterlockedIncrement(&s->ref); return S_OK;
        }
        *out = nullptr; return E_NOINTERFACE;
    }
    static ULONG STDMETHODCALLTYPE AddRef(WvHandler* s) { return InterlockedIncrement(&s->ref); }
    static ULONG STDMETHODCALLTYPE Release(WvHandler* s) {
        ULONG r = InterlockedDecrement(&s->ref);
        if (!r) delete s;
        return r;
    }
    static HRESULT STDMETHODCALLTYPE Invoke(WvHandler* s, HRESULT hr, void* arg) {
        return s->cb ? s->cb(hr, arg) : S_OK;
    }
    static const void* makeVtbl() {
        static const void* v[] = {(const void*)&QI, (const void*)&AddRef,
                                  (const void*)&Release, (const void*)&Invoke};
        return v;
    }
    WvHandler(const GUID& i, std::function<HRESULT(HRESULT, void*)> c)
        : vtbl(makeVtbl()), iid(i), cb(std::move(c)) {}
};

struct WvEnvOptions {
    const void* vtbl;
    LONG ref = 1;
    std::wstring args;
    static HRESULT STDMETHODCALLTYPE QI(WvEnvOptions* s, const GUID& iid, void** out) {
        if (!out) return E_POINTER;
        if (IsEqualGUID(iid, IID_IUnknown_) || IsEqualGUID(iid, IID_EnvOptions)) {
            *out = s; InterlockedIncrement(&s->ref); return S_OK;
        }
        *out = nullptr; return E_NOINTERFACE;
    }
    static ULONG STDMETHODCALLTYPE AddRef(WvEnvOptions* s) { return InterlockedIncrement(&s->ref); }
    static ULONG STDMETHODCALLTYPE Release(WvEnvOptions* s) {
        ULONG r = InterlockedDecrement(&s->ref);
        if (!r) delete s;
        return r;
    }
    static HRESULT dupStr(const std::wstring& v, LPWSTR* out) {
        if (!out) return E_POINTER;
        size_t bytes = (v.size() + 1) * sizeof(wchar_t);
        *out = (LPWSTR)CoTaskMemAlloc(bytes);
        if (!*out) return E_OUTOFMEMORY;
        memcpy(*out, v.c_str(), bytes);
        return S_OK;
    }
    static HRESULT STDMETHODCALLTYPE getArgs(WvEnvOptions* s, LPWSTR* v) { return dupStr(s->args, v); }
    static HRESULT STDMETHODCALLTYPE putArgs(WvEnvOptions* s, LPCWSTR v) {
        s->args = v ? v : L""; return S_OK;
    }
    static HRESULT STDMETHODCALLTYPE getEmpty(WvEnvOptions*, LPWSTR* v) { return dupStr(L"", v); }
    static HRESULT STDMETHODCALLTYPE putIgnore(WvEnvOptions*, LPCWSTR) { return S_OK; }
    static HRESULT STDMETHODCALLTYPE getBool(WvEnvOptions*, BOOL* v) {
        if (v) *v = FALSE; return S_OK;
    }
    static HRESULT STDMETHODCALLTYPE putBool(WvEnvOptions*, BOOL) { return S_OK; }
    static const void* makeVtbl() {
        static const void* v[] = {
            (const void*)&QI, (const void*)&AddRef, (const void*)&Release,
            (const void*)&getArgs, (const void*)&putArgs,
            (const void*)&getEmpty, (const void*)&putIgnore,
            (const void*)&getEmpty, (const void*)&putIgnore,
            (const void*)&getBool, (const void*)&putBool};
        return v;
    }
    WvEnvOptions() : vtbl(makeVtbl()) {}
};

using CreateEnvFn = HRESULT(STDMETHODCALLTYPE*)(PCWSTR, PCWSTR, void*, void*);
using GetVersionFn = HRESULT(STDMETHODCALLTYPE*)(PCWSTR, LPWSTR*);

static CreateEnvFn loadWebView2Loader() {
    static CreateEnvFn fn = nullptr;
    static bool tried = false;
    if (tried) return fn;
    tried = true;
    std::string state = stateDir();
    std::vector<std::string> paths = {exeDir() + "\\WebView2Loader.dll",
                                      state + "\\WebView2Loader.dll"};
#ifdef HAVE_EMBEDDED_WV2_LOADER
    if (!exists(paths[1])) {
        FILE* f = _wfopen(u8w(paths[1]).c_str(), L"wb");
        if (f) {
            fwrite(kWebView2LoaderDll, 1, sizeof(kWebView2LoaderDll), f);
            fclose(f);
        }
    }
#endif
    for (auto& p : paths) {
        HMODULE m = LoadLibraryW(u8w(p).c_str());
        if (!m) continue;
        auto ver = (GetVersionFn)GetProcAddress(
            m, "GetAvailableCoreWebView2BrowserVersionString");
        LPWSTR v = nullptr;
        if (!ver || FAILED(ver(nullptr, &v)) || !v) continue;  // 无运行时
        CoTaskMemFree(v);
        fn = (CreateEnvFn)GetProcAddress(
            m, "CreateCoreWebView2EnvironmentWithOptions");
        if (fn) return fn;
    }
    return nullptr;
}

static RECT webRect() {
    RECT rc;
    GetClientRect(g_wnd, &rc);
    rc.bottom -= scale(34);  // 底部状态栏
    if (rc.bottom < 0) rc.bottom = 0;
    return rc;
}
static void layoutWebView() {
    if (g_wvController) {
        RECT rc = webRect();
        vfn<HRESULT(STDMETHODCALLTYPE*)(void*, RECT)>(g_wvController, 6)(
            g_wvController, rc);
    }
}
static void navigateWorkbench() {
    if (g_wvView)
        vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPCWSTR)>(g_wvView, 5)(
            g_wvView, u8w(g_url).c_str());
}

// 打开 WebView2；无 loader/运行时返回 false，调用方回退系统浏览器
static bool openWebView() {
    if (g_wvController) { navigateWorkbench(); return true; }
    CreateEnvFn createEnv = loadWebView2Loader();
    if (!createEnv) return false;
    std::string userData = stateDir() + "\\webview2-workbench";
    ensureDir(userData);
    auto* options = new WvEnvOptions();
    options->args = L"--disable-features=Translate";
    if (g_forceDark) options->args += L" --force-dark-mode";
    auto* envHandler = new WvHandler(IID_EnvDone,
        [](HRESULT hr, void* env) -> HRESULT {
            if (FAILED(hr) || !env) {
                auto* p = new std::wstring(
                    L"内置浏览器环境创建失败（WebView2 运行时异常）。\n"
                    L"点「浏览器打开」用系统浏览器进工作台，或安装/修复 "
                    L"Microsoft Edge WebView2 Runtime 后重启本程序。");
                PostMessageW(g_wnd, WM_APP_FAIL, 0, (LPARAM)p);
                return S_OK;
            }
            g_wvEnv = env;
            auto* ctrlHandler = new WvHandler(IID_CtrlDone,
                [](HRESULT hr2, void* ctrl) -> HRESULT {
                    if (FAILED(hr2) || !ctrl) {
                        auto* p = new std::wstring(
                            L"内置浏览器创建失败。点「浏览器打开」先用系统浏览器，"
                            L"或重启本程序再试。");
                        PostMessageW(g_wnd, WM_APP_FAIL, 0, (LPARAM)p);
                        return S_OK;
                    }
                    g_wvController = ctrl;
                    layoutWebView();
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL)>(ctrl, 4)(ctrl, TRUE);
                    void* view = nullptr;
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void**)>(ctrl, 25)(ctrl, &view);
                    g_wvView = view;
                    if (view) {
                        void* settings = nullptr;
                        if (SUCCEEDED(vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void**)>(
                                view, 3)(view, &settings)) && settings) {
                            vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL)>(
                                settings, 10)(settings, FALSE);  // 状态栏关
                            vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL)>(
                                settings, 12)(settings, FALSE);  // DevTools 关
                            comRelease(settings);
                        }
                        navigateWorkbench();
                    }
                    InvalidateRect(g_wnd, nullptr, TRUE);
                    return S_OK;
                });
            HRESULT hr3 = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, HWND, void*)>(
                env, 3)(env, g_wnd, ctrlHandler);
            ctrlHandler->Release(ctrlHandler);
            if (FAILED(hr3)) {
                auto* p = new std::wstring(L"内置浏览器创建失败，请重启本程序或用「浏览器打开」。");
                PostMessageW(g_wnd, WM_APP_FAIL, 0, (LPARAM)p);
            }
            return S_OK;
        });
    HRESULT hr = createEnv(nullptr, u8w(userData).c_str(), options, envHandler);
    envHandler->Release(envHandler);
    options->Release(options);
    return SUCCEEDED(hr);
}

static void closeWebView() {
    if (g_wvController)
        vfn<HRESULT(STDMETHODCALLTYPE*)(void*)>(g_wvController, 24)(g_wvController);
    comRelease(g_wvView); g_wvView = nullptr;
    comRelease(g_wvController); g_wvController = nullptr;
    comRelease(g_wvEnv); g_wvEnv = nullptr;
}

// ------------------------------------------------------------------ 托盘
static void trayAdd() {
    if (g_trayAdded || g_noTray) return;
    NOTIFYICONDATAW nid{};
    nid.cbSize = sizeof(nid);
    nid.hWnd = g_wnd;
    nid.uID = 1;
    nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    nid.uCallbackMessage = WM_APP_TRAY;
    nid.hIcon = LoadIconW(g_hi, MAKEINTRESOURCEW(1));
    if (!nid.hIcon) nid.hIcon = LoadIcon(nullptr, IDI_APPLICATION);
    wcscpy_s(nid.szTip, L"Muse2API 工作台");
    g_trayAdded = Shell_NotifyIconW(NIM_ADD, &nid) != FALSE;
}
static void trayRemove() {
    if (!g_trayAdded) return;
    NOTIFYICONDATAW nid{};
    nid.cbSize = sizeof(nid);
    nid.hWnd = g_wnd;
    nid.uID = 1;
    Shell_NotifyIconW(NIM_DELETE, &nid);
    g_trayAdded = false;
}
static void showWindow() {
    ShowWindow(g_wnd, SW_SHOWNORMAL);
    SetForegroundWindow(g_wnd);
    layoutWebView();
}
static void openInBrowser() {
    ShellExecuteW(nullptr, L"open", u8w(g_url).c_str(), nullptr, nullptr,
                  SW_SHOWNORMAL);
}
static void openLog() {
    ensureDir(g_root + "\\logs");
    if (!exists(logPath())) {
        FILE* f = _wfopen(u8w(logPath()).c_str(), L"wb");
        if (f) fclose(f);
    }
    ShellExecuteW(nullptr, L"open", u8w(logPath()).c_str(), nullptr, nullptr,
                  SW_SHOWNORMAL);
}
static void restartService() {
    if (g_remote) { navigateWorkbench(); return; }
    if (!g_owned) {
        setStatus(L"服务不是本窗口启动的（复用已有服务），请到原启动窗口重启");
        return;
    }
    setStatus(L"正在重启服务…");
    g_ready = false;
    if (g_wvController)
        vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL)>(g_wvController, 4)(
            g_wvController, FALSE);
    std::thread([]() {
        stopServer();
        // 等端口释放再拉起，避免新服务撞上旧端口
        for (int i = 0; i < 20 && httpHealth(g_port, 200); i++) Sleep(250);
        PostMessageW(g_wnd, WM_APP_STATUS, 0,
                     (LPARAM)new std::wstring(L"正在重新拉起服务…"));
        startServerAsync();
    }).detach();
    InvalidateRect(g_wnd, nullptr, TRUE);
}

// ------------------------------------------------------------------ 界面
static HWND g_btnBrowser, g_btnRestart, g_btnLog, g_btnUpdate;
static HFONT g_font = nullptr, g_fontBig = nullptr;

static void layoutControls() {
    RECT rc;
    GetClientRect(g_wnd, &rc);
    int barH = scale(34), btnH = scale(24), y = rc.bottom - barH + scale(5);
    int widths[] = {scale(92), scale(92), scale(72), scale(72)};
    HWND btns[] = {g_btnBrowser, g_btnRestart, g_btnLog, g_btnUpdate};
    int x = rc.right - scale(8);
    for (int i = 3; i >= 0; i--) {
        x -= widths[i];
        MoveWindow(btns[i], x, y, widths[i] - scale(6), btnH, TRUE);
    }
    layoutWebView();
}

static void drawButton(DRAWITEMSTRUCT* d) {
    bool hot = (d->itemState & ODS_SELECTED) != 0;
    HBRUSH br = CreateSolidBrush(hot ? kBtnHot : kBtn);
    HPEN pen = CreatePen(PS_SOLID, 1, RGB(0x33, 0x40, 0x5E));
    HGDIOBJ ob = SelectObject(d->hDC, br);
    HGDIOBJ op = SelectObject(d->hDC, pen);
    RoundRect(d->hDC, d->rcItem.left, d->rcItem.top, d->rcItem.right,
              d->rcItem.bottom, scale(8), scale(8));
    SelectObject(d->hDC, ob);
    SelectObject(d->hDC, op);
    DeleteObject(br);
    DeleteObject(pen);
    wchar_t text[64];
    GetWindowTextW(d->hwndItem, text, 64);
    SetBkMode(d->hDC, TRANSPARENT);
    SetTextColor(d->hDC, (d->itemState & ODS_DISABLED) ? kMuted : kText);
    SelectObject(d->hDC, g_font);
    DrawTextW(d->hDC, text, -1, &d->rcItem,
              DT_CENTER | DT_VCENTER | DT_SINGLELINE);
}

static void paintSplash(HDC dc, RECT rc) {
    HBRUSH bg = CreateSolidBrush(kBg);
    FillRect(dc, &rc, bg);
    DeleteObject(bg);
    SetBkMode(dc, TRANSPARENT);
    int cx = (rc.left + rc.right) / 2;
    int cy = (rc.top + rc.bottom - scale(34)) / 2;
    // 金色四角星（与图标同款意象，简单菱形星）
    POINT star[8];
    int R = scale(34), r = scale(9);
    for (int i = 0; i < 8; i++) {
        double ang = i * 3.14159265 / 4 - 3.14159265 / 2;
        int rad = (i % 2 == 0) ? R : r;
        star[i] = {cx + (int)(rad * cos(ang)), cy - scale(90) + (int)(rad * sin(ang))};
    }
    HBRUSH gold = CreateSolidBrush(kAccent);
    HPEN noPen = (HPEN)GetStockObject(NULL_PEN);
    HGDIOBJ ob = SelectObject(dc, gold);
    HGDIOBJ op = SelectObject(dc, noPen);
    Polygon(dc, star, 8);
    SelectObject(dc, ob);
    SelectObject(dc, op);
    DeleteObject(gold);
    // 旋转加载弧
    if (!g_ready) {
        HPEN arc = CreatePen(PS_SOLID, scale(3), kAccent);
        op = SelectObject(dc, arc);
        int rr = scale(16);
        double a0 = g_spin * 0.35;
        POINT pts[24];
        for (int i = 0; i < 24; i++) {
            double a = a0 + i * 4.2 / 23;
            pts[i] = {cx + (int)(rr * cos(a)), cy + scale(58) + (int)(rr * sin(a))};
        }
        Polyline(dc, pts, 24);
        SelectObject(dc, op);
        DeleteObject(arc);
    }
    RECT t{rc.left + scale(40), cy - scale(40), rc.right - scale(40), cy};
    SelectObject(dc, g_fontBig);
    SetTextColor(dc, kText);
    DrawTextW(dc, L"Muse2API 工作台", -1, &t, DT_CENTER | DT_SINGLELINE);
    RECT s{rc.left + scale(60), cy + scale(4), rc.right - scale(60), cy + scale(90)};
    SelectObject(dc, g_font);
    SetTextColor(dc, kMuted);
    DrawTextW(dc, g_status.c_str(), -1, &s,
              DT_CENTER | DT_WORDBREAK);
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_CREATE: {
            g_font = CreateFontW(-scale(13), 0, 0, 0, FW_NORMAL, 0, 0, 0,
                                 DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0,
                                 L"Microsoft YaHei UI");
            g_fontBig = CreateFontW(-scale(24), 0, 0, 0, FW_SEMIBOLD, 0, 0, 0,
                                    DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0,
                                    L"Microsoft YaHei UI");
            auto mkBtn = [&](const wchar_t* text, int id) {
                return CreateWindowW(L"BUTTON", text,
                    WS_CHILD | WS_VISIBLE | BS_OWNERDRAW,
                    0, 0, 10, 10, hwnd, (HMENU)(INT_PTR)id, g_hi, nullptr);
            };
            g_btnBrowser = mkBtn(L"浏览器打开", ID_BTN_BROWSER);
            g_btnRestart = mkBtn(L"重启服务", ID_BTN_RESTART);
            g_btnLog = mkBtn(L"日志", ID_BTN_LOG);
            g_btnUpdate = mkBtn(L"检查更新", ID_BTN_UPDATE);
            SetTimer(hwnd, 1, 90, nullptr);  // 启动页动画
            return 0;
        }
        case WM_TIMER:
            if (!g_ready || !g_wvController) {
                g_spin++;
                RECT rc = webRect();
                InvalidateRect(hwnd, &rc, FALSE);
            }
            return 0;
        case WM_SIZE:
            layoutControls();
            return 0;
        case WM_DPICHANGED: {
            g_dpi = HIWORD(wp);
            RECT* r = (RECT*)lp;
            SetWindowPos(hwnd, nullptr, r->left, r->top, r->right - r->left,
                         r->bottom - r->top, SWP_NOZORDER | SWP_NOACTIVATE);
            return 0;
        }
        case WM_PAINT: {
            PAINTSTRUCT ps;
            HDC dc = BeginPaint(hwnd, &ps);
            RECT rc;
            GetClientRect(hwnd, &rc);
            if (!g_wvController) paintSplash(dc, rc);
            // 底部状态栏
            RECT bar{0, rc.bottom - scale(34), rc.right, rc.bottom};
            HBRUSH br = CreateSolidBrush(kBar);
            FillRect(dc, &bar, br);
            DeleteObject(br);
            HPEN line = CreatePen(PS_SOLID, 1, RGB(0x24, 0x2E, 0x47));
            HGDIOBJ op = SelectObject(dc, line);
            MoveToEx(dc, 0, bar.top, nullptr);
            LineTo(dc, rc.right, bar.top);
            SelectObject(dc, op);
            DeleteObject(line);
            std::wstring text = g_status;
            if (!g_updateHint.empty()) text += L"　·　" + g_updateHint;
            RECT st{scale(12), bar.top, rc.right - scale(350), rc.bottom};
            SetBkMode(dc, TRANSPARENT);
            SelectObject(dc, g_font);
            SetTextColor(dc, g_updateHint.empty() ? kMuted : kAccent);
            DrawTextW(dc, text.c_str(), -1, &st,
                      DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
            EndPaint(hwnd, &ps);
            return 0;
        }
        case WM_DRAWITEM:
            drawButton((DRAWITEMSTRUCT*)lp);
            return TRUE;
        case WM_COMMAND:
            switch (LOWORD(wp)) {
                case ID_BTN_BROWSER: openInBrowser(); break;
                case ID_BTN_RESTART: restartService(); break;
                case ID_BTN_LOG: openLog(); break;
                case ID_BTN_UPDATE:
                    if (!g_updateHint.empty())
                        ShellExecuteW(nullptr, L"open",
                            L"https://github.com/textxin886/muse2api-integrator/releases/latest",
                            nullptr, nullptr, SW_SHOWNORMAL);
                    else {
                        setStatus(L"正在检查更新…");
                        checkUpdateAsync();
                    }
                    break;
                case ID_TRAY_OPEN: showWindow(); break;
                case ID_TRAY_BROWSER: openInBrowser(); break;
                case ID_TRAY_RESTART: restartService(); break;
                case ID_TRAY_EXIT: DestroyWindow(hwnd); break;
            }
            return 0;
        case WM_APP_STATUS: {
            auto* p = (std::wstring*)lp;
            g_status = *p;
            delete p;
            InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        }
        case WM_APP_READY: {
            g_ready = true;
            g_status = wp ? L"已连接已有服务（关窗不会停它）"
                          : (g_remote ? L"远程工作台" : L"本地服务运行中");
            if (!openWebView()) {
                g_status = L"系统没有 WebView2 运行时，已用默认浏览器打开工作台";
                openInBrowser();
            } else if (g_wvController) {
                vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL)>(g_wvController, 4)(
                    g_wvController, TRUE);
                layoutWebView();
                navigateWorkbench();
            }
            InvalidateRect(hwnd, nullptr, TRUE);
            return 0;
        }
        case WM_APP_FAIL: {
            auto* p = (std::wstring*)lp;
            g_ready = false;
            g_status = *p;
            if (g_wvController)
                vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL)>(g_wvController, 4)(
                    g_wvController, FALSE);
            MessageBoxW(hwnd, p->c_str(), L"Muse2API 工作台",
                        MB_OK | MB_ICONWARNING);
            delete p;
            InvalidateRect(hwnd, nullptr, TRUE);
            return 0;
        }
        case WM_APP_UPDATE: {
            auto* p = (std::wstring*)lp;
            g_updateHint = *p;
            delete p;
            SetWindowTextW(g_btnUpdate, L"有新版");
            InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        }
        case WM_APP_SHOW:
            showWindow();
            return 0;
        case WM_APP_TRAY:
            if (lp == WM_LBUTTONDBLCLK || lp == WM_LBUTTONUP) {
                showWindow();
            } else if (lp == WM_RBUTTONUP) {
                POINT pt;
                GetCursorPos(&pt);
                HMENU menu = CreatePopupMenu();
                AppendMenuW(menu, MF_STRING, ID_TRAY_OPEN, L"打开工作台");
                AppendMenuW(menu, MF_STRING, ID_TRAY_BROWSER, L"在浏览器打开");
                AppendMenuW(menu, MF_STRING, ID_TRAY_RESTART, L"重启服务");
                AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
                AppendMenuW(menu, MF_STRING, ID_TRAY_EXIT, L"退出（停止服务）");
                SetForegroundWindow(hwnd);
                TrackPopupMenu(menu, TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, nullptr);
                DestroyMenu(menu);
            }
            return 0;
        case WM_CLOSE:
            if (!g_noTray && g_trayAdded) {
                ShowWindow(hwnd, SW_HIDE);
                if (!g_trayHintShown) {
                    g_trayHintShown = true;
                    NOTIFYICONDATAW nid{};
                    nid.cbSize = sizeof(nid);
                    nid.hWnd = hwnd;
                    nid.uID = 1;
                    nid.uFlags = NIF_INFO;
                    wcscpy_s(nid.szInfoTitle, L"Muse2API 工作台还在运行");
                    wcscpy_s(nid.szInfo,
                             L"窗口已收进托盘，服务继续跑。右键托盘图标可退出。");
                    Shell_NotifyIconW(NIM_MODIFY, &nid);
                }
                return 0;
            }
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            KillTimer(hwnd, 1);
            trayRemove();
            closeWebView();
            if (g_owned) stopServer();
            if (g_job) { CloseHandle(g_job); g_job = nullptr; }
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static void enableDarkTitleBar(HWND hwnd) {
    HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
    if (!dwm) return;
    using Fn = HRESULT(WINAPI*)(HWND, DWORD, LPCVOID, DWORD);
    auto fn = (Fn)GetProcAddress(dwm, "DwmSetWindowAttribute");
    if (fn) {
        BOOL dark = TRUE;
        if (FAILED(fn(hwnd, 20, &dark, sizeof(dark))))  // Win10 2004+
            fn(hwnd, 19, &dark, sizeof(dark));          // 旧版 Win10
    }
    FreeLibrary(dwm);
}

int WINAPI WinMain(HINSTANCE hi, HINSTANCE, LPSTR, int) {
    g_hi = hi;
    // 参数
    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    std::string rootArg;
    for (int i = 1; i < argc; i++) {
        std::wstring a = argv[i];
        auto next = [&]() { return i + 1 < argc ? wu8(argv[++i]) : std::string(); };
        if (a == L"--port") g_port = atoi(next().c_str());
        else if (a == L"--root") rootArg = next();
        else if (a == L"--url") { g_url = next(); g_remote = true; }
        else if (a == L"--no-tray") g_noTray = true;
        else if (a == L"--force-dark") g_forceDark = true;
        else if (a == L"--help" || a == L"-h") {
            MessageBoxW(nullptr,
                L"Muse2API 工作台桌面版 v" WORKBENCH_VERSION_W L"\n\n"
                L"双击：拉起绿色包内本地服务并打开工作台窗口，关窗收进托盘。\n"
                L"--port 18610     服务端口\n"
                L"--root <目录>    绿色包目录（默认 exe 同目录）\n"
                L"--url <地址>     只开窗连远程工作台，不起本地服务\n"
                L"--no-tray        关窗即退出并停止服务\n"
                L"--force-dark     网页强制深色（实验）",
                L"Muse2API 工作台", MB_OK | MB_ICONINFORMATION);
            return 0;
        }
    }
    if (g_port <= 0 || g_port > 65535) g_port = 18610;
    // 包目录：--root > exe 同目录 > 上一级（exe 被放进子目录时兜底）
    g_root = !rootArg.empty() ? rootArg : exeDir();
    if (!exists(g_root + "\\launcher\\launcher.py")) {
        std::string parent = g_root;
        size_t pos = parent.find_last_of("\\/");
        if (pos != std::string::npos &&
            exists(parent.substr(0, pos) + "\\launcher\\launcher.py"))
            g_root = parent.substr(0, pos);
    }
    if (!g_remote)
        g_url = "http://127.0.0.1:" + std::to_string(g_port) + "/";

    // 单实例：已有窗口就唤醒它，不重复起服务
    HANDLE mutex = CreateMutexW(nullptr, TRUE,
                                L"Muse2APIWorkbenchDesktopSingleInstance");
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        HWND other = FindWindowW(L"Muse2APIWorkbench", nullptr);
        if (other) PostMessageW(other, WM_APP_SHOW, 0, 0);
        return 0;
    }

    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    {   // 清单已声明 PerMonitorV2，这里再兜底（旧系统没有该 API 时静默）
        HMODULE u32 = GetModuleHandleW(L"user32.dll");
        using DpiFn = BOOL(WINAPI*)(HANDLE);
        auto fn = u32 ? (DpiFn)GetProcAddress(u32, "SetProcessDpiAwarenessContext")
                      : nullptr;
        if (fn) fn((HANDLE)-4);  // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    }
    HDC dc = GetDC(nullptr);
    g_dpi = GetDeviceCaps(dc, LOGPIXELSX);
    ReleaseDC(nullptr, dc);

    WNDCLASSW wc{};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hi;
    wc.lpszClassName = L"Muse2APIWorkbench";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hIcon = LoadIconW(hi, MAKEINTRESOURCEW(1));
    if (!wc.hIcon) wc.hIcon = LoadIcon(nullptr, IDI_APPLICATION);
    wc.hbrBackground = CreateSolidBrush(kBg);
    RegisterClassW(&wc);

    int w = scale(1280), h = scale(840);
    int x = (GetSystemMetrics(SM_CXSCREEN) - w) / 2;
    int y = (GetSystemMetrics(SM_CYSCREEN) - h) / 2;
    g_wnd = CreateWindowExW(0, L"Muse2APIWorkbench",
        L"Muse2API 工作台 v" WORKBENCH_VERSION_W,
        WS_OVERLAPPEDWINDOW, x, y, w, h, nullptr, nullptr, hi, nullptr);
    if (!g_wnd) return 1;
    enableDarkTitleBar(g_wnd);
    ShowWindow(g_wnd, SW_SHOWNORMAL);
    UpdateWindow(g_wnd);
    layoutControls();
    trayAdd();

    if (g_remote) {
        g_status = L"正在打开远程工作台…";
        PostMessageW(g_wnd, WM_APP_READY, 0, 0);
    } else {
        startServerAsync();
    }
    checkUpdateAsync();

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    if (mutex) CloseHandle(mutex);
    WSACleanup();
    return (int)msg.wParam;
}
