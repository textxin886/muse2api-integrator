// Muse 账号登录器（原生 Win32 单文件 exe）
// 单窗口完成全部操作：左侧面板（服务地址/API Key/标签/代理、登录并同步、
// 测试连接/代理、批量文件/粘贴批量、账号列表、日志区），右侧内嵌
// WebView2 登录 muse.ai（系统 Edge WebView2 运行时，不打包 Chromium；
// 每号独立 userDataFolder 隔离）-> CookieManager 取 cookie（含 HttpOnly）
// -> 检测到登录自动同步服务器账号池。暗色主题（深灰底 + 橙色强调，与
// 工作台一致），DPI 自适应，冷启动不初始化 WebView2（首次登录才加载）。
// WebView2Loader.dll 构建时嵌入 exe（见 fetch_webview2_loader.ps1 生成的
// webview2_loader_bytes.h，运行时释放到 %LOCALAPPDATA% 再加载）；
// 没有 loader 或系统无 WebView2 运行时时，右侧明确提示并回退旧的隔离
// Edge/Chrome 容器 + CDP 取 cookie（回退才会开外部浏览器窗口）。
// 代理防风控：每号独立代理（批量文本可逐号带），登录浏览器走代理——
// 带账密 S5/HTTP 代理经进程内本地转发（浏览器只连 127.0.0.1 无账密
// SOCKS5，转发层带账密连上游，绕开 Chromium --proxy-server 不支持
// URL 账密的限制），同步后绑定到服务器账号；「测试代理」真连
// muse.ai:443 验证并显示延迟/出口 IP。
// GUI 批量在同一进程同一窗口内跑队列（不 spawn 终端），日志进日志区 +
// batch.log，状态写 batch-status.json；命令行 --batch/--status 保留供
// Muse 操控。密码不进日志/状态文件，邮箱脱敏。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <functional>
#include <initializer_list>
#include <winhttp.h>
#include <shellapi.h>
#include <commdlg.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <string>
#include <vector>
#include <thread>
#include <mutex>
#include <memory>
#include <algorithm>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <random>

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "advapi32.lib")

// 与仓库 VERSION 对齐（改版本时同步 app.rc 的 VERSIONINFO）
static const char* kAppVersion = "0.3.15";

static HWND g_server, g_key, g_label, g_proxy, g_btn, g_status;
static HWND g_test, g_open, g_show, g_cancel, g_batchFile, g_batchPaste;
static HWND g_testProxy, g_list, g_logEdit, g_browserTitle;
static HWND g_modeBtn[3] = {}; // 代理来源切换：单个/文本池/提取链接
static int g_dpi = 96;
static COLORREF g_statusColor = RGB(0x9A, 0xA0, 0xA6);
static bool g_keyVisible = false;
static bool g_guiMode = false; // true=双击 GUI 单窗口；false=命令行 --batch/--status
static std::atomic<int> g_state{0}; // 0 idle, 1 waiting login, 2 syncing
static PROCESS_INFORMATION g_proc{};
static int g_port = 0;
static std::string g_curLabel;
#define WM_SET_STATUS   (WM_APP + 1)
#define WM_SYNC_DONE    (WM_APP + 2)
#define WM_TEST_DONE    (WM_APP + 3)
#define WM_LOG          (WM_APP + 4)  // LPARAM: std::wstring* 日志一行
#define WM_BATCH_ITEM   (WM_APP + 5)  // LPARAM: BatchItemUpdate*
#define WM_BATCH_DONE   (WM_APP + 6)  // WPARAM: 失败数
#define WM_OPEN_WEBVIEW (WM_APP + 7)  // LPARAM: WebViewReq*（工作线程->主线程）
#define WM_CLOSE_WEBVIEW (WM_APP + 8) // LPARAM: HANDLE 完成事件（可空）
#define WM_PROXY_DONE   (WM_APP + 9)
#define WM_UPDATE_AVAIL (WM_APP + 10) // LPARAM: std::wstring* "版本|下载页"
#define WM_BROWSER_TITLE (WM_APP + 11) // LPARAM: std::wstring*
#define WM_MCP_ACTION (WM_APP + 20) // LPARAM: McpAction*（MCP 线程->主线程，SendMessage 同步）
// 账号列表一行（主线程维护；批量队列逐项状态 / 单号登录状态）
struct ListRow {
    std::string label, email, status = "pending", msg; // pending|running|ok|fail
};
static std::vector<ListRow> g_listRows;
static std::atomic<bool> g_batchCancel{false};
static std::atomic<bool> g_singleAllocPendingFwd{false};
static std::atomic<bool> g_singleAllocCancel{false};
static std::atomic<bool> g_proxyTestRunning{false};
static HWND g_mainWnd = nullptr;
static void logLine(const std::string& s); // 定义在窗口区，线程安全

// ------------------------------------------------------------ 编码转换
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
static std::string getText(HWND h) {
    int n = GetWindowTextLengthW(h);
    std::wstring w(n + 1, 0);
    GetWindowTextW(h, &w[0], n + 1);
    w.resize(n);
    return wu8(w);
}
static std::string trimCopy(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n");
    if (a == std::string::npos) return "";
    return s.substr(a, s.find_last_not_of(" \t\r\n") - a + 1);
}
// 服务地址归一：去空格、没写协议补 http://、去掉末尾斜杠
static std::string normalizeServer(std::string s) {
    s = trimCopy(s);
    if (!s.empty() && s.find("://") == std::string::npos) s = "http://" + s;
    while (s.size() > 8 && s.back() == '/') s.pop_back();
    return s;
}
// 线程安全地更新状态行（GUI 模式同时进日志区）；命令行模式无窗口则忽略
static void setStatus(const std::string& s) {
    if (!g_guiMode || !g_mainWnd) return;
    auto* p = new std::wstring(u8w(s));
    if (!PostMessageW(g_mainWnd, WM_SET_STATUS, 0, (LPARAM)p)) delete p;
}

// ------------------------------------------------------------ 工具
static std::string exeDir() {
    wchar_t buf[MAX_PATH];
    GetModuleFileNameW(nullptr, buf, MAX_PATH);
    std::wstring w(buf);
    size_t pos = w.find_last_of(L"\\/");
    return wu8(pos == std::wstring::npos ? L"." : w.substr(0, pos));
}
// 浏览器隔离容器放 %LOCALAPPDATA%\Muse账号登录器\profiles\<标签>，exe 同目录只留 exe+config.json
static void ensureDir(const std::string& path) {
    std::string cur;
    for (size_t i = 0; i <= path.size(); i++) {
        if (i == path.size() || path[i] == '\\' || path[i] == '/') {
            if (cur.size() > 2) CreateDirectoryW(u8w(cur).c_str(), nullptr);
            if (i < path.size()) cur += '\\';
        } else cur += path[i];
    }
}
static std::string appDataDir() {
    wchar_t buf[MAX_PATH];
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", buf, MAX_PATH);
    if (n > 0 && n < MAX_PATH)
        return wu8(std::wstring(buf)) + "\\Muse账号登录器";
    return exeDir(); // 兜底：拿不到 LOCALAPPDATA 时才用 exe 同目录
}
static std::string profileDir(const std::string& label) {
    std::string p = appDataDir() + "\\profiles\\" + label;
    ensureDir(p);
    return p;
}
static std::string safeLabel(std::string s) {
    std::string out;
    for (char c : s)
        out += (isalnum((unsigned char)c) || c == '.' || c == '_' || c == '-') ? c : '_';
    return (out.empty() || out == "." || out == "..") ? "" : out;
}
static int freePort() {
    SOCKET s = socket(AF_INET, SOCK_STREAM, 0);
    sockaddr_in a{}; a.sin_family = AF_INET; a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    bind(s, (sockaddr*)&a, sizeof(a));
    int len = sizeof(a); getsockname(s, (sockaddr*)&a, &len);
    int port = ntohs(a.sin_port);
    closesocket(s);
    return port;
}
static std::string regString(HKEY root, const std::wstring& sub,
                             const wchar_t* name, DWORD flags = 0) {
    wchar_t buf[MAX_PATH * 2] = {};
    DWORD bytes = sizeof(buf);
    if (RegGetValueW(root, sub.c_str(), name,
                     RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | flags,
                     nullptr, buf, &bytes) != ERROR_SUCCESS)
        return "";
    std::wstring w(buf);
    if (!w.empty() && w.front() == L'"') { // 带引号路径取引号内
        size_t e = w.find(L'"', 1);
        if (e != std::wstring::npos) w = w.substr(1, e - 1);
    }
    return wu8(w);
}
static bool fileExists(const std::string& p) {
    return !p.empty() &&
           GetFileAttributesW(u8w(p).c_str()) != INVALID_FILE_ATTRIBUTES;
}
static std::string findBrowser() {
    // 1) 注册表 App Paths（装到任意位置都能找到）
    for (const wchar_t* exe : {L"msedge.exe", L"chrome.exe"}) {
        std::wstring sub = std::wstring(
            L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\") + exe;
        for (HKEY root : {HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER}) {
            std::string p = regString(root, sub, nullptr);
            if (fileExists(p)) return p;
        }
    }
    // 2) 常见安装路径（环境变量拼，不写死盘符）
    std::vector<std::string> cands;
    for (const char* env : {"ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"}) {
        char base[MAX_PATH];
        if (!GetEnvironmentVariableA(env, base, MAX_PATH)) continue;
        cands.push_back(std::string(base) + "\\Microsoft\\Edge\\Application\\msedge.exe");
        cands.push_back(std::string(base) + "\\Google\\Chrome\\Application\\chrome.exe");
    }
    for (auto& c : cands) if (fileExists(c)) return c;
    return "";
}
// WebView2 运行时注册表版本（EdgeUpdate Clients，pv 值）；空=注册表没查到
static std::string webView2RuntimeVersion() {
    const wchar_t* guid = L"{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    for (HKEY root : {HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER})
        for (const wchar_t* view : {L"SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\",
                                    L"SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\"}) {
            std::string pv = regString(root, std::wstring(view) + guid, L"pv");
            if (!pv.empty() && pv != "0.0.0.0") return pv;
        }
    return "";
}

// ------------------------------------------------------------ 本地 HTTP (CDP)
static std::string httpGetLocal(int port, const std::string& path) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, 0);
    sockaddr_in a{}; a.sin_family = AF_INET; a.sin_port = htons((u_short)port);
    inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
    DWORD to = 3000;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&to, sizeof(to));
    if (connect(s, (sockaddr*)&a, sizeof(a)) != 0) { closesocket(s); return ""; }
    std::string req = "GET " + path + " HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    send(s, req.c_str(), (int)req.size(), 0);
    std::string resp; char buf[8192]; int n;
    while ((n = recv(s, buf, sizeof(buf), 0)) > 0) resp.append(buf, n);
    closesocket(s);
    size_t pos = resp.find("\r\n\r\n");
    return pos == std::string::npos ? "" : resp.substr(pos + 4);
}

// ------------------------------------------------------------ 最小 WebSocket 客户端
struct WS {
    SOCKET s = INVALID_SOCKET;
    std::string buf;
    bool connectTo(int port, const std::string& path) {
        s = socket(AF_INET, SOCK_STREAM, 0);
        sockaddr_in a{}; a.sin_family = AF_INET; a.sin_port = htons((u_short)port);
        inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
        DWORD to = 15000;
        setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&to, sizeof(to));
        if (connect(s, (sockaddr*)&a, sizeof(a)) != 0) return false;
        // Sec-WebSocket-Key: 16 随机字节 base64
        unsigned char raw[16];
        std::mt19937 rng((unsigned)GetTickCount() ^ (unsigned)GetCurrentProcessId());
        for (auto& b : raw) b = (unsigned char)rng();
        static const char* B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        std::string key;
        for (int i = 0; i < 16; i += 3) {
            int v = raw[i] << 16 | (i + 1 < 16 ? raw[i + 1] << 8 : 0) | (i + 2 < 16 ? raw[i + 2] : 0);
            key += B64[(v >> 18) & 63]; key += B64[(v >> 12) & 63];
            key += i + 1 < 16 ? B64[(v >> 6) & 63] : '=';
            key += i + 2 < 16 ? B64[v & 63] : '=';
        }
        std::string req = "GET " + path + " HTTP/1.1\r\nHost: 127.0.0.1:" +
            std::to_string(port) + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            "Sec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n\r\n";
        send(s, req.c_str(), (int)req.size(), 0);
        while (buf.find("\r\n\r\n") == std::string::npos) {
            char tmp[4096]; int n = recv(s, tmp, sizeof(tmp), 0);
            if (n <= 0) return false;
            buf.append(tmp, n);
        }
        if (buf.find(" 101") == std::string::npos) return false;
        buf = buf.substr(buf.find("\r\n\r\n") + 4);
        return true;
    }
    bool recvExact(size_t n, std::string& out) {
        while (buf.size() < n) {
            char tmp[65536]; int r = recv(s, tmp, sizeof(tmp), 0);
            if (r <= 0) return false;
            buf.append(tmp, r);
        }
        out = buf.substr(0, n); buf.erase(0, n);
        return true;
    }
    void sendFrame(int opcode, const std::string& data) {
        unsigned char mask[4];
        std::mt19937 rng((unsigned)GetTickCount() ^ (unsigned)data.size());
        for (auto& b : mask) b = (unsigned char)rng();
        std::string head;
        head += (char)(0x80 | opcode);
        size_t n = data.size();
        if (n < 126) head += (char)(0x80 | n);
        else if (n < 65536) { head += (char)(0x80 | 126); head += (char)(n >> 8); head += (char)n; }
        else { head += (char)(0x80 | 127); for (int i = 7; i >= 0; i--) head += (char)(n >> (8 * i)); }
        head.append((char*)mask, 4);
        std::string masked = data;
        for (size_t i = 0; i < n; i++) masked[i] ^= mask[i % 4];
        send(s, head.c_str(), (int)head.size(), 0);
        send(s, masked.c_str(), (int)masked.size(), 0);
    }
    bool recvText(std::string& out) {
        out.clear();
        while (true) {
            std::string h;
            if (!recvExact(2, h)) return false;
            bool fin = h[0] & 0x80; int op = h[0] & 0x0F;
            bool masked = h[1] & 0x80; uint64_t n = h[1] & 0x7F;
            if (n == 126) { std::string e; if (!recvExact(2, e)) return false; n = ((unsigned char)e[0] << 8) | (unsigned char)e[1]; }
            else if (n == 127) { std::string e; if (!recvExact(8, e)) return false; n = 0; for (char c : e) n = (n << 8) | (unsigned char)c; }
            std::string mask;
            if (masked && !recvExact(4, mask)) return false;
            std::string payload;
            if (n && !recvExact((size_t)n, payload)) return false;
            if (masked) for (size_t i = 0; i < payload.size(); i++) payload[i] ^= mask[i % 4];
            if (op == 0x9) { sendFrame(0xA, payload); continue; }
            if (op == 0x8) return false;
            if (op == 0x1 || op == 0x2 || op == 0x0) {
                out += payload;
                if (fin) return true;
            }
        }
    }
    void close() { if (s != INVALID_SOCKET) closesocket(s); s = INVALID_SOCKET; }
};

// ------------------------------------------------------------ JSON 小工具
static std::string jsonUnescape(const std::string& s) {
    std::string out;
    for (size_t i = 0; i < s.size(); i++) {
        if (s[i] != '\\' || i + 1 >= s.size()) { out += s[i]; continue; }
        char c = s[++i];
        switch (c) {
            case 'n': out += '\n'; break;
            case 't': out += '\t'; break;
            case 'r': out += '\r'; break;
            case 'b': out += '\b'; break;
            case 'f': out += '\f'; break;
            case 'u': {
                if (i + 4 < s.size()) {
                    unsigned cp = (unsigned)strtoul(s.substr(i + 1, 4).c_str(), nullptr, 16);
                    i += 4;
                    if (cp >= 0xD800 && cp <= 0xDBFF && i + 6 < s.size() &&
                        s[i + 1] == '\\' && s[i + 2] == 'u') {
                        unsigned lo = (unsigned)strtoul(s.substr(i + 3, 4).c_str(), nullptr, 16);
                        if (lo >= 0xDC00 && lo <= 0xDFFF) {
                            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                            i += 6;
                        }
                    }
                    if (cp < 0x80) out += (char)cp;
                    else if (cp < 0x800) { out += (char)(0xC0 | cp >> 6); out += (char)(0x80 | cp & 63); }
                    else if (cp < 0x10000) { out += (char)(0xE0 | cp >> 12); out += (char)(0x80 | (cp >> 6) & 63); out += (char)(0x80 | cp & 63); }
                    else { out += (char)(0xF0 | cp >> 18); out += (char)(0x80 | (cp >> 12) & 63); out += (char)(0x80 | (cp >> 6) & 63); out += (char)(0x80 | cp & 63); }
                }
                break;
            }
            default: out += c;
        }
    }
    return out;
}
static std::string jsonEscape(const std::string& s) {
    std::string out;
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) { char b[8]; snprintf(b, 8, "\\u%04x", c); out += b; }
                else out += (char)c;
        }
    }
    return out;
}
// 在 obj 里取 "key":"value"，找不到返回空且 found=false
static std::string jsonStr(const std::string& obj, const std::string& key, bool& found) {
    found = false;
    std::string pat = "\"" + key + "\"";
    size_t p = obj.find(pat);
    if (p == std::string::npos) return "";
    p = obj.find(':', p + pat.size());
    if (p == std::string::npos) return "";
    p = obj.find('"', p);
    if (p == std::string::npos) return "";
    std::string raw;
    for (size_t i = p + 1; i < obj.size(); i++) {
        if (obj[i] == '\\' && i + 1 < obj.size()) { raw += obj[i]; raw += obj[i + 1]; i++; }
        else if (obj[i] == '"') break;
        else raw += obj[i];
    }
    found = true;
    return jsonUnescape(raw);
}
static double jsonNum(const std::string& obj, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t p = obj.find(pat);
    if (p == std::string::npos) return -1;
    p = obj.find(':', p + pat.size());
    if (p == std::string::npos) return -1;
    return strtod(obj.c_str() + p + 1, nullptr);
}

// ------------------------------------------------------------ config.json
// proxy_mode: 0 单个代理 / 1 文本代理池 / 2 提取链接
struct Config {
    std::string server, key, proxy, proxyPool, proxyExtract;
    int proxyMode = 0;
};
static Config loadConfig() {
    Config c; c.server = "http://127.0.0.1:18610";
    FILE* f = _wfopen(u8w(exeDir() + "\\config.json").c_str(), L"rb");
    if (!f) return c;
    std::string content; char buf[4096]; size_t n;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) content.append(buf, n);
    fclose(f);
    bool found; std::string v;
    v = jsonStr(content, "server", found); if (found && !v.empty()) c.server = v;
    v = jsonStr(content, "api_key", found); if (found) c.key = v;
    return c;
}
static void saveConfig(const Config& c) {
    FILE* f = _wfopen(u8w(exeDir() + "\\config.json").c_str(), L"wb");
    if (!f) return;
    std::string out = "{\n  \"server\": \"" + jsonEscape(c.server) +
        "\",\n  \"api_key\": \"" + jsonEscape(c.key) +
        "\",\n  \"proxy\": \"" + jsonEscape(c.proxy) +
        "\",\n  \"proxy_mode\": " + std::to_string(c.proxyMode) +
        ",\n  \"proxy_pool\": \"" + jsonEscape(c.proxyPool) +
        "\",\n  \"proxy_extract\": \"" + jsonEscape(c.proxyExtract) + "\"\n}\n";
    fwrite(out.c_str(), 1, out.size(), f);
    fclose(f);
}

struct Cookie { std::string name, value; long long expires = -1; };

// ------------------------------------------------------------ 取 cookie
static bool extractCookies(int port, std::vector<Cookie>& out, std::string& err) {
    std::string list;
    for (int i = 0; i < 50; i++) {
        list = httpGetLocal(port, "/json/list");
        if (!list.empty()) break;
        Sleep(400);
    }
    bool found;
    std::string wsUrl = jsonStr(list, "webSocketDebuggerUrl", found);
    if (!found) { err = "回退容器还没准备好，请等容器窗口打开 muse.ai 后再点同步"; return false; }
    size_t p = wsUrl.find("/devtools/");
    std::string path = p == std::string::npos ? "/" : wsUrl.substr(p);
    WS ws;
    if (!ws.connectTo(port, path)) { err = "连不上回退容器，请确认容器窗口还开着，再点一次同步"; return false; }
    ws.sendFrame(0x1, "{\"id\":1,\"method\":\"Network.getCookies\","
                      "\"params\":{\"urls\":[\"https://muse.ai/\","
                      "\"https://www.muse.ai/\"]}}");
    std::string resp;
    bool ok = false;
    for (int i = 0; i < 20 && ws.recvText(resp); i++)
        if (resp.find("\"id\":1") != std::string::npos) { ok = true; break; }
    ws.close();
    if (!ok) { err = "从回退容器读取登录状态超时，请确认已在容器里登录后重试"; return false; }
    // 逐个 cookie 对象解析（字符串感知的大括号匹配）
    size_t arr = resp.find("\"cookies\"");
    if (arr == std::string::npos) { err = "没读到登录状态，请在容器里登录 muse.ai 后再点同步"; return false; }
    for (size_t i = arr; i < resp.size(); i++) {
        if (resp[i] != '{') continue;
        int depth = 0; bool inStr = false; size_t j = i;
        for (; j < resp.size(); j++) {
            char c = resp[j];
            if (inStr) { if (c == '\\') j++; else if (c == '"') inStr = false; }
            else if (c == '"') inStr = true;
            else if (c == '{') depth++;
            else if (c == '}' && --depth == 0) break;
        }
        std::string obj = resp.substr(i, j - i + 1);
        bool fn, fv, fd;
        std::string name = jsonStr(obj, "name", fn);
        std::string value = jsonStr(obj, "value", fv);
        std::string domain = jsonStr(obj, "domain", fd);
        if (fn && fv &&
            (domain.find("muse.ai") != std::string::npos ||
             name.rfind("hatch", 0) == 0)) {
            Cookie c; c.name = name; c.value = value;
            double e = jsonNum(obj, "expires");
            if (e > 0) c.expires = (long long)e;
            out.push_back(c);
        }
        i = j;
    }
    for (auto& c : out) if (c.name == "hatch_sess") return true;
    err = "还没检测到登录：请在容器窗口里登录 muse.ai（看到聊天界面）后再点同步";
    return false;
}

// ------------------------------------------------------------ 同步服务器 (WinHTTP)
// 通用请求：method + 路径后缀（拼在 server 后），返回 HTTP 状态码（0=连不上）
static int httpRequest(const std::string& server, const std::string& key,
                       const std::wstring& method, const std::string& suffix,
                       const std::string& body, std::string& resp) {
    resp.clear();
    std::wstring wserver = u8w(server);
    URL_COMPONENTSW uc{}; uc.dwStructSize = sizeof(uc);
    wchar_t host[256] = {}, path[1024] = {};
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path; uc.dwUrlPathLength = 1024;
    if (!WinHttpCrackUrl(wserver.c_str(), 0, 0, &uc)) return 0;
    std::wstring wpath = path;
    while (!wpath.empty() && wpath.back() == L'/') wpath.pop_back();
    wpath += u8w(suffix);
    HINTERNET ses = WinHttpOpen(L"MuseLogin/1.1", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                                WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!ses) return 0;
    WinHttpSetTimeouts(ses, 10000, 10000, 30000, 30000);
    HINTERNET conn = WinHttpConnect(ses, host, uc.nPort, 0);
    DWORD flags = uc.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET req = conn ? WinHttpOpenRequest(conn, method.c_str(), wpath.c_str(),
                                              nullptr, WINHTTP_NO_REFERER,
                                              WINHTTP_DEFAULT_ACCEPT_TYPES, flags)
                         : nullptr;
    int code = 0;
    if (req) {
        std::wstring hdr = L"Authorization: Bearer " + u8w(key) +
                           L"\r\nContent-Type: application/json";
        if (WinHttpSendRequest(req, hdr.c_str(), (DWORD)hdr.size(),
                               body.empty() ? WINHTTP_NO_REQUEST_DATA
                                            : (LPVOID)body.c_str(),
                               (DWORD)body.size(), (DWORD)body.size(), 0) &&
            WinHttpReceiveResponse(req, nullptr)) {
            DWORD c = 0, sz = sizeof(c);
            WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE |
                                WINHTTP_QUERY_FLAG_NUMBER,
                                WINHTTP_HEADER_NAME_BY_INDEX, &c, &sz,
                                WINHTTP_NO_HEADER_INDEX);
            code = (int)c;
            DWORD avail = 0;
            while (WinHttpQueryDataAvailable(req, &avail) && avail) {
                std::string chunk(avail, 0); DWORD read = 0;
                if (!WinHttpReadData(req, &chunk[0], avail, &read)) break;
                resp.append(chunk.data(), read);
            }
        }
    }
    if (req) WinHttpCloseHandle(req);
    if (conn) WinHttpCloseHandle(conn);
    WinHttpCloseHandle(ses);
    return code;
}

// 查同 label 账号 id（覆盖用）；没有返回空
static std::string findAccountId(const std::string& server, const std::string& key,
                                 const std::string& label) {
    std::string resp;
    if (httpRequest(server, key, L"GET", "/admin/accounts", "", resp) != 200)
        return "";
    for (size_t i = 0; i < resp.size(); i++) {
        if (resp[i] != '{') continue;
        int depth = 0; bool inStr = false; size_t j = i;
        for (; j < resp.size(); j++) {
            char c = resp[j];
            if (inStr) { if (c == '\\') j++; else if (c == '"') inStr = false; }
            else if (c == '"') inStr = true;
            else if (c == '{') depth++;
            else if (c == '}' && --depth == 0) break;
        }
        std::string obj = resp.substr(i, j - i + 1);
        bool fl, fi;
        if (jsonStr(obj, "label", fl) == label && fl) {
            std::string id = jsonStr(obj, "id", fi);
            if (fi && !id.empty()) return id;
        }
        i = j;
    }
    return "";
}

// 同步：同 label 已存在则更新其 cookie（保留代理等设置，不产生重复号），
// 不存在才新增。note 返回「已覆盖更新」/「已新增」。
static bool syncToServer(const std::string& server, const std::string& key,
                         const std::string& label,
                         const std::vector<Cookie>& cookies, std::string& err,
                         std::string& note, const std::string& proxy = "") {
    std::string ck = "\"cookies\":{";
    for (size_t i = 0; i < cookies.size(); i++) {
        if (i) ck += ",";
        ck += "\"" + jsonEscape(cookies[i].name) + "\":\"" +
              jsonEscape(cookies[i].value) + "\"";
    }
    ck += "},\"expires\":{";
    bool first = true;
    for (auto& c : cookies) if (c.expires > 0) {
        if (!first) ck += ",";
        first = false;
        ck += "\"" + jsonEscape(c.name) + "\":" + std::to_string(c.expires);
    }
    ck += "}";
    std::string id = findAccountId(server, key, label);
    std::string resp; int code;
    if (!id.empty()) {
        code = httpRequest(server, key, L"POST",
                           "/admin/accounts/" + id + "/cookies",
                           "{" + ck + "}", resp);
        note = "已覆盖更新同标签账号";
    } else {
        code = httpRequest(server, key, L"POST", "/admin/accounts",
                           "{\"label\":\"" + jsonEscape(label) + "\"," + ck + "}",
                           resp);
        note = "已新增账号";
    }
    if (code >= 200 && code < 300) {
        // 本机系统代理（127.0.0.1）只对这台电脑有效，不绑到服务器账号
        bool localProxy = proxy.find("127.0.0.1") != std::string::npos ||
                          proxy.find("localhost") != std::string::npos;
        if (!proxy.empty() && !localProxy) {
            std::string aid = !id.empty() ? id : findAccountId(server, key, label);
            std::string presp;
            int pcode = aid.empty() ? 0 : httpRequest(
                server, key, L"PATCH", "/admin/accounts/" + aid,
                "{\"proxy\":{\"server\":\"" + jsonEscape(proxy) + "\"}}", presp);
            note += (pcode >= 200 && pcode < 300) ? "，代理已绑定"
                                                  : "，代理绑定失败";
        }
        return true;
    }
    // 报错中文友好 + 下一步建议，不贴原始错误码/响应体
    if (code == 0)
        err = "连不上服务器：检查服务地址和端口对不对、服务器是否在运行，再点「测试连接」确认";
    else if (code == 401 || code == 403)
        err = "服务器拒绝了同步：API Key 不对，请填工作台的管理密钥（首次运行控制台打印的那个）";
    else if (code == 404)
        err = "服务器上找不到账号池接口：服务地址可能填错了，或服务器版本太旧，请核对地址后重试";
    else if (code >= 500)
        err = "服务器内部出错：稍等一会儿再重试；一直失败就看服务器日志";
    else
        err = "同步被服务器拒绝：检查标签和配置后重试，或点「测试连接」排查";
    (void)resp;
    return false;
}

// ------------------------------------------------------------ 代理防风控
// 支持 socks5://[用户:密码@]IP:端口、http://[用户:密码@]IP:端口、裸 IP:端口
// （裸格式自动探测 SOCKS5 / HTTP）。登录浏览器走代理：无账密显式代理直接
// 传 --proxy-server；带账密或裸格式经进程内本地转发（浏览器只连
// 127.0.0.1 无账密 SOCKS5，转发层带账密连上游），因为 Chromium 的
// --proxy-server 不支持 URL 内账密。域名由上游代理解析，不走本地 DNS。
struct ProxySpec {
    std::string scheme; // socks5 | http | ""（裸 IP:端口，自动探测）
    std::string user, pass, host;
    int port = 0;
    bool hasAuth = false;
};
static std::string urlDecode(const std::string& s) {
    std::string out;
    for (size_t i = 0; i < s.size(); i++) {
        if (s[i] == '%' && i + 2 < s.size() &&
            isxdigit((unsigned char)s[i + 1]) && isxdigit((unsigned char)s[i + 2])) {
            out += (char)strtol(s.substr(i + 1, 2).c_str(), nullptr, 16);
            i += 2;
        } else out += s[i];
    }
    return out;
}
static bool parseProxy(const std::string& raw, ProxySpec& sp, std::string& err) {
    std::string s = trimCopy(raw);
    sp = ProxySpec();
    size_t p = s.find("://");
    if (p != std::string::npos) {
        sp.scheme = s.substr(0, p);
        for (auto& c : sp.scheme) c = (char)tolower((unsigned char)c);
        if (sp.scheme == "socks5h" || sp.scheme == "socks") sp.scheme = "socks5";
        if (sp.scheme == "https") sp.scheme = "http";
        if (sp.scheme != "socks5" && sp.scheme != "http") {
            err = "代理协议只支持 socks5:// 或 http://（也可以直接填 IP:端口）";
            return false;
        }
        s = s.substr(p + 3);
    }
    size_t slash = s.find('/');
    if (slash != std::string::npos) s = s.substr(0, slash);
    size_t at = s.rfind('@');
    if (at != std::string::npos) {
        std::string auth = s.substr(0, at);
        s = s.substr(at + 1);
        size_t colon = auth.find(':');
        sp.user = urlDecode(colon == std::string::npos ? auth
                                                       : auth.substr(0, colon));
        sp.pass = colon == std::string::npos
                      ? "" : urlDecode(auth.substr(colon + 1));
        sp.hasAuth = !sp.user.empty();
    }
    if (!s.empty() && s[0] == '[') { // IPv6 [::1]:端口
        size_t rb = s.find(']');
        if (rb == std::string::npos || rb + 1 >= s.size() || s[rb + 1] != ':') {
            err = "代理格式不对：应为 socks5://用户:密码@IP:端口、http://IP:端口 或 IP:端口";
            return false;
        }
        sp.host = s.substr(1, rb - 1);
        sp.port = atoi(s.substr(rb + 2).c_str());
    } else {
        size_t colon = s.rfind(':');
        if (colon == std::string::npos) {
            err = "代理格式不对：应为 socks5://用户:密码@IP:端口、http://IP:端口 或 IP:端口";
            return false;
        }
        sp.host = s.substr(0, colon);
        sp.port = atoi(s.substr(colon + 1).c_str());
    }
    if (sp.host.empty() || sp.port <= 0 || sp.port > 65535) {
        err = "代理格式不对：应为 socks5://用户:密码@IP:端口、http://IP:端口 或 IP:端口";
        return false;
    }
    return true;
}
// 日志/界面显示用（绝不带账密）
static std::string proxyDisplay(const ProxySpec& sp) {
    std::string h = sp.host.find(':') != std::string::npos
                        ? "[" + sp.host + "]" : sp.host;
    return (sp.scheme.empty() ? "" : sp.scheme + "://") + h + ":" +
           std::to_string(sp.port);
}
static std::string base64Encode(const std::string& in) {
    static const char* B64 =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    for (size_t i = 0; i < in.size(); i += 3) {
        int v = (unsigned char)in[i] << 16 |
                (i + 1 < in.size() ? (unsigned char)in[i + 1] << 8 : 0) |
                (i + 2 < in.size() ? (unsigned char)in[i + 2] : 0);
        out += B64[(v >> 18) & 63]; out += B64[(v >> 12) & 63];
        out += i + 1 < in.size() ? B64[(v >> 6) & 63] : '=';
        out += i + 2 < in.size() ? B64[v & 63] : '=';
    }
    return out;
}
static bool sendAllSock(SOCKET s, const std::string& data) {
    size_t off = 0;
    while (off < data.size()) {
        int n = send(s, data.c_str() + off, (int)(data.size() - off), 0);
        if (n <= 0) return false;
        off += (size_t)n;
    }
    return true;
}
static bool recvExactSock(SOCKET s, size_t n, std::string& out) {
    out.clear();
    while (out.size() < n) {
        char buf[4096];
        int r = recv(s, buf, (int)std::min(sizeof(buf), n - out.size()), 0);
        if (r <= 0) return false;
        out.append(buf, r);
    }
    return true;
}
// 连代理服务器本身（带超时）；err 为友好文案
static SOCKET connectTcp(const std::string& host, int port, int timeoutMs,
                         std::string& err) {
    addrinfo hints{}; hints.ai_socktype = SOCK_STREAM; hints.ai_family = AF_UNSPEC;
    addrinfo* res = nullptr;
    if (getaddrinfo(host.c_str(), std::to_string(port).c_str(), &hints, &res) != 0 ||
        !res) {
        err = "代理地址解析不了：检查代理 IP/域名和端口有没有填错";
        return INVALID_SOCKET;
    }
    SOCKET s = INVALID_SOCKET;
    for (addrinfo* ai = res; ai; ai = ai->ai_next) {
        s = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (s == INVALID_SOCKET) continue;
        u_long nb = 1;
        ioctlsocket(s, FIONBIO, &nb);
        int rc = connect(s, ai->ai_addr, (int)ai->ai_addrlen);
        if (rc != 0 && WSAGetLastError() == WSAEWOULDBLOCK) {
            fd_set wf; FD_ZERO(&wf); FD_SET(s, &wf);
            timeval tv{timeoutMs / 1000, (timeoutMs % 1000) * 1000};
            rc = select(0, nullptr, &wf, nullptr, &tv) > 0 ? 0 : -1;
            if (rc == 0) {
                int soErr = 0; int len = sizeof(soErr);
                getsockopt(s, SOL_SOCKET, SO_ERROR, (char*)&soErr, &len);
                if (soErr != 0) rc = -1;
            }
        }
        if (rc == 0) {
            u_long block = 0;
            ioctlsocket(s, FIONBIO, &block);
            DWORD to = 10000;
            setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&to, sizeof(to));
            setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (char*)&to, sizeof(to));
            break;
        }
        closesocket(s); s = INVALID_SOCKET;
    }
    freeaddrinfo(res);
    if (s == INVALID_SOCKET)
        err = "连不上代理服务器：检查代理 IP 和端口、代理是否已过期/被防火墙拦";
    return s;
}
// 已连上 SOCKS5 代理后做认证 + CONNECT 到目标
static bool socks5Handshake(SOCKET s, const ProxySpec& sp,
                            const std::string& targetHost, int targetPort,
                            std::string& err) {
    std::string greet = sp.hasAuth ? std::string("\x05\x02\x00\x02", 4)
                                   : std::string("\x05\x01\x00", 3);
    std::string resp;
    if (!sendAllSock(s, greet) || !recvExactSock(s, 2, resp) ||
        (unsigned char)resp[0] != 5) {
        err = "代理不是 SOCKS5 或已失效：确认代理类型，http 代理请填 http:// 开头";
        return false;
    }
    if ((unsigned char)resp[1] == 2) { // 用户名/密码认证
        if (!sp.hasAuth || sp.user.size() > 255 || sp.pass.size() > 255) {
            err = "这个代理需要账密：请按 socks5://用户:密码@IP:端口 填写";
            return false;
        }
        std::string auth;
        auth += (char)1; auth += (char)sp.user.size(); auth += sp.user;
        auth += (char)sp.pass.size(); auth += sp.pass;
        if (!sendAllSock(s, auth) || !recvExactSock(s, 2, resp) ||
            resp[1] != 0) {
            err = "代理账密被拒绝：检查用户名和密码有没有填错/过期";
            return false;
        }
    } else if ((unsigned char)resp[1] != 0) {
        err = "代理拒绝了连接方式：确认代理类型和账密填写正确";
        return false;
    }
    std::string req("\x05\x01\x00", 3);
    in_addr v4{}; in6_addr v6{};
    if (inet_pton(AF_INET, targetHost.c_str(), &v4) == 1) {
        req += (char)1; req.append((char*)&v4, 4);
    } else if (inet_pton(AF_INET6, targetHost.c_str(), &v6) == 1) {
        req += (char)4; req.append((char*)&v6, 16);
    } else {
        if (targetHost.size() > 255) { err = "目标域名太长"; return false; }
        req += (char)3; req += (char)targetHost.size(); req += targetHost;
    }
    req += (char)(targetPort >> 8); req += (char)targetPort;
    if (!sendAllSock(s, req) || !recvExactSock(s, 4, resp) ||
        (unsigned char)resp[0] != 5) {
        err = "代理连目标时断开了：代理可能已失效，换一个代理再试";
        return false;
    }
    if (resp[1] != 0) {
        err = "代理连不上目标站：代理可能已失效或被目标拒绝，换一个代理再试";
        return false;
    }
    int skip = 0;
    if ((unsigned char)resp[3] == 1) skip = 4 + 2;
    else if ((unsigned char)resp[3] == 4) skip = 16 + 2;
    else if ((unsigned char)resp[3] == 3) {
        std::string lenB;
        if (!recvExactSock(s, 1, lenB)) return false;
        skip = (unsigned char)lenB[0] + 2;
    }
    std::string bound;
    return skip == 0 || recvExactSock(s, (size_t)skip, bound);
}
// 已连上 HTTP 代理后做 CONNECT 隧道；leftover 为响应头后多读到的字节
static bool httpConnectHandshake(SOCKET s, const ProxySpec& sp,
                                 const std::string& targetHost, int targetPort,
                                 std::string& err, std::string* leftover) {
    std::string host = targetHost.find(':') != std::string::npos
                           ? "[" + targetHost + "]" : targetHost;
    std::string req = "CONNECT " + host + ":" + std::to_string(targetPort) +
                      " HTTP/1.1\r\nHost: " + host + ":" +
                      std::to_string(targetPort) + "\r\n";
    if (sp.hasAuth)
        req += "Proxy-Authorization: Basic " +
               base64Encode(sp.user + ":" + sp.pass) + "\r\n";
    req += "Proxy-Connection: keep-alive\r\n\r\n";
    if (!sendAllSock(s, req)) {
        err = "代理连目标时断开了：代理可能已失效，换一个代理再试";
        return false;
    }
    std::string resp;
    while (resp.find("\r\n\r\n") == std::string::npos && resp.size() < 16384) {
        char buf[4096];
        int n = recv(s, buf, sizeof(buf), 0);
        if (n <= 0) break;
        resp.append(buf, n);
    }
    size_t headEnd = resp.find("\r\n\r\n");
    if (headEnd == std::string::npos) {
        err = "代理不是 HTTP 代理或已失效：确认代理类型，S5 代理请填 socks5:// 开头";
        return false;
    }
    int code = 0;
    sscanf(resp.c_str(), "HTTP/%*s %d", &code);
    if (code == 407) {
        err = sp.hasAuth ? "代理账密被拒绝：检查用户名和密码有没有填错/过期"
                         : "这个代理需要账密：请按 http://用户:密码@IP:端口 填写";
        return false;
    }
    if (code != 200) {
        err = "代理连不上目标站：代理可能已失效或被目标拒绝，换一个代理再试";
        return false;
    }
    if (leftover) *leftover = resp.substr(headEnd + 4);
    return true;
}
// 经代理连到目标，返回已建隧道的 socket；裸 IP:端口先试 SOCKS5 再试 HTTP
static SOCKET connectViaProxy(const ProxySpec& sp, const std::string& targetHost,
                              int targetPort, std::string& err,
                              std::string* effScheme = nullptr,
                              std::string* leftover = nullptr,
                              int timeoutMs = 8000) {
    std::vector<std::string> tries =
        sp.scheme.empty() ? std::vector<std::string>{"socks5", "http"}
                          : std::vector<std::string>{sp.scheme};
    for (auto& scheme : tries) {
        std::string e1;
        SOCKET s = connectTcp(sp.host, sp.port, timeoutMs, e1);
        if (s == INVALID_SOCKET) { err = e1; return INVALID_SOCKET; }
        if (tries.size() > 1) {
            // 裸格式探测：错协议握手别等太久，3 秒没响应就换下一种
            DWORD to = 3000;
            setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (char*)&to, sizeof(to));
        }
        bool ok = scheme == "socks5"
                      ? socks5Handshake(s, sp, targetHost, targetPort, e1)
                      : httpConnectHandshake(s, sp, targetHost, targetPort, e1,
                                             leftover);
        if (ok) {
            if (effScheme) *effScheme = scheme;
            return s;
        }
        closesocket(s);
        err = e1;
        // 账密被拒 / 连不上代理本身时换协议也没用，直接报
        if (e1.find("账密") != std::string::npos) return INVALID_SOCKET;
    }
    if (sp.scheme.empty())
        err = "这个代理 SOCKS5 和 HTTP 都连不通：确认代理类型、账密和端口，或换一个代理";
    return INVALID_SOCKET;
}
// 本地转发：浏览器连 127.0.0.1 无账密 SOCKS5，转发层带账密连上游代理。
// 一次只跑一个登录会话（单号/批量逐个），全局单实例。
struct LocalProxy {
    SOCKET listenSock = INVALID_SOCKET;
    int port = 0;
    ProxySpec upstream;
    std::atomic<bool> stop{false};
    std::mutex mu;
    std::vector<SOCKET> conns; // 仅用于 stop 时 shutdown
};
static std::shared_ptr<LocalProxy> g_localProxy;
static void localProxyConn(std::shared_ptr<LocalProxy> lp, SOCKET client) {
    SOCKET upstream = INVALID_SOCKET;
    auto track = [&](SOCKET s) {
        std::lock_guard<std::mutex> lk(lp->mu);
        lp->conns.push_back(s);
    };
    auto untrackClose = [&](SOCKET s) {
        if (s == INVALID_SOCKET) return;
        {
            std::lock_guard<std::mutex> lk(lp->mu);
            auto& v = lp->conns;
            v.erase(std::remove(v.begin(), v.end(), s), v.end());
        }
        closesocket(s);
    };
    track(client);
    std::string head;
    bool ok = recvExactSock(client, 2, head) && (unsigned char)head[0] == 5;
    std::string methods;
    if (ok) ok = recvExactSock(client, (unsigned char)head[1], methods);
    if (ok) ok = sendAllSock(client, std::string("\x05\x00", 2));
    std::string req, target;
    int targetPort = 0;
    if (ok) ok = recvExactSock(client, 4, req);
    if (ok && (unsigned char)req[1] != 1) { // 只支持 CONNECT
        sendAllSock(client, std::string("\x05\x07\x00\x01\x00\x00\x00\x00\x00\x00", 10));
        ok = false;
    }
    if (ok) {
        unsigned char atyp = (unsigned char)req[3];
        if (atyp == 1) {
            std::string b;
            ok = recvExactSock(client, 4, b);
            if (ok) {
                char ip[64];
                inet_ntop(AF_INET, b.c_str(), ip, sizeof(ip));
                target = ip;
            }
        } else if (atyp == 3) {
            std::string lenB;
            ok = recvExactSock(client, 1, lenB) &&
                 recvExactSock(client, (unsigned char)lenB[0], target);
        } else if (atyp == 4) {
            std::string b;
            ok = recvExactSock(client, 16, b);
            if (ok) {
                char ip[64];
                inet_ntop(AF_INET6, b.c_str(), ip, sizeof(ip));
                target = ip;
            }
        } else ok = false;
        std::string pb;
        if (ok && recvExactSock(client, 2, pb))
            targetPort = ((unsigned char)pb[0] << 8) | (unsigned char)pb[1];
        else ok = false;
    }
    std::string err, leftover;
    if (ok) {
        upstream = connectViaProxy(lp->upstream, target, targetPort, err,
                                   nullptr, &leftover);
        ok = upstream != INVALID_SOCKET;
        if (ok) {
            track(upstream);
            DWORD to = 0; // 转发长连接不设收超时，靠对端关闭/stop shutdown
            setsockopt(upstream, SOL_SOCKET, SO_RCVTIMEO, (char*)&to, sizeof(to));
            setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, (char*)&to, sizeof(to));
        }
    }
    if (!ok) {
        sendAllSock(client, std::string("\x05\x05\x00\x01\x00\x00\x00\x00\x00\x00", 10));
        untrackClose(upstream);
        untrackClose(client);
        return;
    }
    if (!sendAllSock(client, std::string("\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00", 10)) ||
        (!leftover.empty() && !sendAllSock(client, leftover))) {
        untrackClose(upstream);
        untrackClose(client);
        return;
    }
    // 双向转发
    char buf[16384];
    while (!lp->stop) {
        fd_set rf; FD_ZERO(&rf);
        FD_SET(client, &rf); FD_SET(upstream, &rf);
        timeval tv{1, 0};
        int r = select(0, &rf, nullptr, nullptr, &tv);
        if (r < 0) break;
        if (r == 0) continue;
        bool dead = false;
        if (FD_ISSET(client, &rf)) {
            int n = recv(client, buf, sizeof(buf), 0);
            if (n <= 0 || !sendAllSock(upstream, std::string(buf, n))) dead = true;
        }
        if (!dead && FD_ISSET(upstream, &rf)) {
            int n = recv(upstream, buf, sizeof(buf), 0);
            if (n <= 0 || !sendAllSock(client, std::string(buf, n))) dead = true;
        }
        if (dead) break;
    }
    untrackClose(upstream);
    untrackClose(client);
}
static void stopLocalProxy() {
    auto lp = g_localProxy;
    if (!lp) return;
    g_localProxy.reset();
    lp->stop = true;
    if (lp->listenSock != INVALID_SOCKET) {
        // 先连一下唤醒可能阻塞在 accept 的线程，再关监听
        SOCKET wake = socket(AF_INET, SOCK_STREAM, 0);
        if (wake != INVALID_SOCKET) {
            sockaddr_in a{}; a.sin_family = AF_INET;
            a.sin_port = htons((u_short)lp->port);
            inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
            connect(wake, (sockaddr*)&a, sizeof(a));
            closesocket(wake);
        }
        shutdown(lp->listenSock, SD_BOTH);
        closesocket(lp->listenSock);
        lp->listenSock = INVALID_SOCKET;
    }
    std::lock_guard<std::mutex> lk(lp->mu);
    for (SOCKET s : lp->conns) shutdown(s, SD_BOTH);
}
static bool startLocalProxy(const ProxySpec& sp, int& port, std::string& err) {
    stopLocalProxy();
    auto lp = std::make_shared<LocalProxy>();
    lp->upstream = sp;
    lp->listenSock = socket(AF_INET, SOCK_STREAM, 0);
    sockaddr_in a{}; a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    a.sin_port = 0;
    if (lp->listenSock == INVALID_SOCKET ||
        bind(lp->listenSock, (sockaddr*)&a, sizeof(a)) != 0 ||
        listen(lp->listenSock, 32) != 0) {
        err = "本地代理转发启动失败：重启登录器再试，或换无账密代理";
        if (lp->listenSock != INVALID_SOCKET) closesocket(lp->listenSock);
        return false;
    }
    int len = sizeof(a);
    getsockname(lp->listenSock, (sockaddr*)&a, &len);
    lp->port = ntohs(a.sin_port);
    port = lp->port;
    g_localProxy = lp;
    std::thread([lp]() {
        while (!lp->stop) {
            SOCKET c = accept(lp->listenSock, nullptr, nullptr);
            if (c == INVALID_SOCKET) break;
            if (lp->stop) { closesocket(c); break; }
            std::thread(localProxyConn, lp, c).detach();
        }
    }).detach();
    return true;
}
// 给浏览器用的 --proxy-server 值；proxy 为空返回空 arg。
// 带账密/裸格式走本地转发；失败返回 false（绝不静默直连暴露真实 IP）。
static bool browserProxyArg(const std::string& proxy, std::string& arg,
                            std::string& err) {
    arg.clear();
    if (trimCopy(proxy).empty()) return true;
    ProxySpec sp;
    if (!parseProxy(proxy, sp, err)) return false;
    if (!sp.scheme.empty() && !sp.hasAuth) {
        std::string hostPort = (sp.host.find(':') != std::string::npos
                                    ? "[" + sp.host + "]" : sp.host) +
                               ":" + std::to_string(sp.port);
        // WebView2 AdditionalBrowserArguments 里 --proxy-server=http://host:port
        // 会让环境创建同步报 E_INVALIDARG(0x80070057)（真机 v0.3.10 系统代理
        // 127.0.0.1:7897 复现）；HTTP 代理按 Chromium 规范只传 host:port，
        // SOCKS5 必须带 scheme 区分协议。
        arg = sp.scheme == "socks5" ? "socks5://" + hostPort : hostPort;
        return true;
    }
    int port = 0;
    if (!startLocalProxy(sp, port, err)) return false;
    arg = "socks5://127.0.0.1:" + std::to_string(port);
    return true;
}
// 测试代理：真连 muse.ai:443（隧道 + TLS 探测），再查出口 IP。
// 返回给用户看的一行结果。
static std::string testProxyCore(const std::string& proxy, bool wantExit,
                                 bool& ok, std::string& effScheme,
                                 long long& msOut) {
    ok = false; effScheme.clear(); msOut = 0;
    ProxySpec sp; std::string err;
    if (!parseProxy(proxy, sp, err)) return "✗ " + err;
    ULONGLONG t0 = GetTickCount64();
    std::string eff;
    SOCKET s = connectViaProxy(sp, "muse.ai", 443, err, &eff, nullptr, 6000);
    if (s == INVALID_SOCKET) return "✗ 代理不可用：" + err;
    long long ms = (long long)(GetTickCount64() - t0);
    msOut = ms; effScheme = eff;
    // TLS ClientHello 探测（SNI=muse.ai），收到 ServerHello 才算真通
    bool tlsOk = false;
    {
        std::string hello;
        auto put16 = [&](int v) { hello += (char)(v >> 8); hello += (char)v; };
        std::string body;
        body += std::string("\x03\x03", 2); // TLS1.2
        std::mt19937 rng((unsigned)GetTickCount() ^ (unsigned)GetCurrentProcessId());
        for (int i = 0; i < 32; i++) body += (char)rng();
        body += (char)0; // session id
        const unsigned short ciphers[] = {0xc02f, 0xc030, 0xcca9, 0xcca8,
                                          0xc013, 0xc014, 0x009c, 0x009d,
                                          0x002f, 0x0035};
        body += (char)0; body += (char)(sizeof(ciphers));
        for (auto c : ciphers) { body += (char)(c >> 8); body += (char)c; }
        body += std::string("\x01\x00", 2); // compression: null
        std::string sni = "muse.ai";
        std::string ext;
        ext += std::string("\x00\x00", 2); // server_name
        int sniLen = 2 + 1 + 2 + (int)sni.size();
        ext += (char)(sniLen >> 8); ext += (char)sniLen;
        int listLen = 1 + 2 + (int)sni.size();
        ext += (char)(listLen >> 8); ext += (char)listLen;
        ext += (char)0;
        ext += (char)(sni.size() >> 8); ext += (char)sni.size();
        ext += sni;
        ext += std::string("\x00\x0b\x00\x02\x01\x00", 6); // ec_point_formats
        // supported_groups: x25519, secp256r1, secp384r1
        ext += std::string("\x00\x0a\x00\x08\x00\x06\x00\x1d\x00\x17\x00\x18", 12);
        // signature_algorithms（缺了现代 TLS 服务器会拒绝握手）
        ext += std::string("\x00\x0d\x00\x12\x00\x10"
                           "\x04\x03\x08\x04\x04\x01\x05\x03"
                           "\x08\x05\x05\x01\x08\x06\x06\x01", 22);
        body += (char)(ext.size() >> 8); body += (char)ext.size();
        body += ext;
        hello += std::string("\x16\x03\x01", 3);
        put16((int)body.size() + 4);
        hello += (char)1; // ClientHello
        hello += (char)(body.size() >> 16); hello += (char)(body.size() >> 8);
        hello += (char)body.size();
        hello += body;
        if (sendAllSock(s, hello)) {
            char b[5];
            int n = recv(s, b, sizeof(b), 0);
            tlsOk = n >= 3 && (unsigned char)b[0] == 0x16 &&
                    (unsigned char)b[1] == 0x03;
        }
    }
    closesocket(s);
    if (!tlsOk)
        return "✗ 代理隧道通了但 muse.ai 的 TLS 没响应：代理可能在拦截/劫持流量，换一个代理再试";
    // 出口 IP（经同一代理查 IP 回显服务；失败不影响可用结论）
    std::string exitIp;
    if (wantExit) {
        ProxySpec sp2 = sp;
        if (sp2.scheme.empty()) sp2.scheme = eff;
        std::string e2;
        SOCKET s2 = connectViaProxy(sp2, "api.ipify.org", 80, e2);
        if (s2 != INVALID_SOCKET) {
            sendAllSock(s2, "GET / HTTP/1.1\r\nHost: api.ipify.org\r\n"
                            "Connection: close\r\n\r\n");
            std::string resp; char buf[4096]; int n;
            while ((n = recv(s2, buf, sizeof(buf), 0)) > 0)
                resp.append(buf, n);
            closesocket(s2);
            size_t p = resp.find("\r\n\r\n");
            if (p != std::string::npos) {
                std::string ip = trimCopy(resp.substr(p + 4));
                bool valid = !ip.empty() && ip.size() <= 45;
                for (char c : ip)
                    if (!isdigit((unsigned char)c) && c != '.' && c != ':')
                        valid = false;
                if (valid) exitIp = ip;
            }
        }
    }
    ok = true;
    std::string kind = eff == "socks5" ? "SOCKS5" : "HTTP";
    return "✓ 代理可用（" + kind + " " + proxyDisplay(sp) + "）：连 muse.ai 延迟 " +
           std::to_string(ms) + "ms" +
           (exitIp.empty() ? "，出口 IP 未查到" : "，出口 IP " + exitIp);
}
static std::string testProxy(const std::string& proxy, bool& ok) {
    std::string eff; long long ms = 0;
    return testProxyCore(proxy, true, ok, eff, ms);
}
// 测活（不查出口 IP，快）：真连 muse.ai:443 隧道 + TLS 探测
static bool proxyAlive(const std::string& proxy, std::string& effScheme,
                       long long& ms) {
    bool ok = false;
    testProxyCore(proxy, false, ok, effScheme, ms);
    return ok;
}
// 归一成 scheme://[用户:密码@]host:port（裸格式补上测活探明的协议，
// 绑定到服务器账号时协议明确）；解析失败原样返回
static std::string normalizeProxy(const std::string& proxy,
                                  const std::string& effScheme) {
    ProxySpec sp; std::string err;
    if (!parseProxy(proxy, sp, err)) return proxy;
    std::string scheme = sp.scheme.empty() ? effScheme : sp.scheme;
    if (scheme.empty()) return proxy;
    std::string out = scheme + "://";
    if (sp.hasAuth) out += sp.user + ":" + sp.pass + "@";
    out += (sp.host.find(':') != std::string::npos ? "[" + sp.host + "]"
                                                   : sp.host);
    out += ":" + std::to_string(sp.port);
    return out;
}
static std::string proxyKey(const std::string& proxy) {
    ProxySpec sp; std::string err;
    if (!parseProxy(proxy, sp, err)) return proxy;
    return sp.host + ":" + std::to_string(sp.port) + "|" + sp.user;
}
static void blog(const std::string& s); // 定义在批量区（GUI 进日志区）

// ------------------------------------------------------------ 代理池
// 来源三选一：单个代理 / 文本多行导入 / 提取链接（访问一次取一个
// ip:端口）。文本导入去重；分配时逐个测活（真连 muse.ai:443），
// 失效自动换下一个；同一进程内已分配的代理不重复分给别的账号。
struct ProxyPool {
    std::mutex mu;
    int mode = 0; // 0 单个 / 1 文本池 / 2 提取链接
    std::string single, extractUrl;
    std::vector<std::string> items;  // 文本池/提取备用，未分配
    std::vector<std::string> used;   // 已分配 key，去重
    int deadCount = 0;
    bool singleTested = false, singleOk = false;
    std::string singleEff;
};
static ProxyPool g_pool;
static void poolStatusPost(); // 定义在窗口区
static bool poolEnabled() { return g_pool.mode == 1 || g_pool.mode == 2; }
// 文本导入：逐行（也认逗号/分号分隔），校验 + 去重，返回有效个数
static int poolImportText(const std::string& text, int& invalid, int& dup) {
    invalid = 0; dup = 0;
    std::lock_guard<std::mutex> lk(g_pool.mu);
    g_pool.items.clear();
    std::string norm = text;
    for (auto& c : norm) if (c == ',' || c == ';' || c == '\t') c = '\n';
    size_t i = 0;
    while (i <= norm.size()) {
        size_t j = norm.find('\n', i);
        std::string line = trimCopy(norm.substr(
            i, j == std::string::npos ? j : j - i));
        i = j == std::string::npos ? norm.size() + 1 : j + 1;
        if (line.empty() || line[0] == '#') continue;
        ProxySpec sp; std::string err;
        if (!parseProxy(line, sp, err)) { invalid++; continue; }
        std::string key = proxyKey(line);
        bool exists = false;
        for (auto& x : g_pool.items) if (proxyKey(x) == key) exists = true;
        if (exists) { dup++; continue; }
        g_pool.items.push_back(line);
    }
    return (int)g_pool.items.size();
}
static void poolInit(int mode, const std::string& single,
                     const std::string& poolText,
                     const std::string& extractUrl) {
    {
        std::lock_guard<std::mutex> lk(g_pool.mu);
        g_pool.mode = mode;
        g_pool.single = trimCopy(single);
        g_pool.extractUrl = trimCopy(extractUrl);
        g_pool.used.clear();
        g_pool.deadCount = 0;
        g_pool.singleTested = false; g_pool.singleOk = false;
        g_pool.items.clear();
    }
    if (mode == 1) {
        int invalid = 0, dup = 0;
        int n = poolImportText(poolText, invalid, dup);
        blog("… 代理池导入 " + std::to_string(n) + " 个" +
             (dup ? "，去重 " + std::to_string(dup) + " 个" : "") +
             (invalid ? "，格式不对跳过 " + std::to_string(invalid) + " 行" : ""));
    } else if (mode == 2) {
        blog("… 代理来源：提取链接（每个账号访问一次取一个，失效自动再取）");
    }
    poolStatusPost();
}
// 通用 GET（提取链接用，http/https，带 UA，超时 10 秒）
static bool httpGetUrl(const std::string& url, std::string& resp,
                       std::string& err) {
    resp.clear();
    std::wstring wurl = u8w(url);
    URL_COMPONENTSW uc{}; uc.dwStructSize = sizeof(uc);
    wchar_t host[256] = {}, path[2048] = {}, extra[2048] = {};
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path; uc.dwUrlPathLength = 2048;
    uc.lpszExtraInfo = extra; uc.dwExtraInfoLength = 2048;
    if (!WinHttpCrackUrl(wurl.c_str(), 0, 0, &uc) || !host[0]) {
        err = "提取链接格式不对：应为 http:// 或 https:// 开头的完整链接";
        return false;
    }
    std::wstring wpath = path[0] ? path : L"/";
    wpath += extra; // 查询串（提取参数）
    HINTERNET ses = WinHttpOpen(L"MuseLogin/1.1",
                                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                                WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!ses) { err = "提取链接访问失败，请检查网络后重试"; return false; }
    WinHttpSetTimeouts(ses, 8000, 8000, 10000, 10000);
    HINTERNET conn = WinHttpConnect(ses, host, uc.nPort, 0);
    DWORD flags = uc.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET req = conn ? WinHttpOpenRequest(conn, L"GET", wpath.c_str(),
                                              nullptr, WINHTTP_NO_REFERER,
                                              WINHTTP_DEFAULT_ACCEPT_TYPES, flags)
                         : nullptr;
    bool ok = false;
    if (req && WinHttpSendRequest(req, WINHTTP_NO_ADDITIONAL_HEADERS, 0,
                                  WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
        WinHttpReceiveResponse(req, nullptr)) {
        DWORD code = 0, sz = sizeof(code);
        WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE |
                            WINHTTP_QUERY_FLAG_NUMBER,
                            WINHTTP_HEADER_NAME_BY_INDEX, &code, &sz,
                            WINHTTP_NO_HEADER_INDEX);
        DWORD avail = 0;
        while (WinHttpQueryDataAvailable(req, &avail) && avail &&
               resp.size() < 65536) {
            std::string chunk(avail, 0); DWORD read = 0;
            if (!WinHttpReadData(req, &chunk[0], avail, &read)) break;
            resp.append(chunk.data(), read);
        }
        ok = code >= 200 && code < 300;
        if (!ok)
            err = "提取链接返回异常（可能额度用完或链接失效），检查链接后重试";
    } else {
        err = "访问提取链接失败：检查链接和网络后重试";
    }
    if (req) WinHttpCloseHandle(req);
    if (conn) WinHttpCloseHandle(conn);
    WinHttpCloseHandle(ses);
    return ok;
}
// 从提取响应里抠代理：认 ip:端口、scheme://[账密@]ip:端口、
// JSON 的 {"ip":"1.2.3.4","port":8080}；去重后返回
static std::vector<std::string> parseExtractResponse(const std::string& resp) {
    std::vector<std::string> out;
    auto add = [&](const std::string& cand) {
        ProxySpec sp; std::string err;
        if (!parseProxy(cand, sp, err)) return;
        if (sp.host.find('.') == std::string::npos) return;
        std::string key = proxyKey(cand);
        for (auto& x : out) if (proxyKey(x) == key) return;
        out.push_back(cand);
    };
    std::string norm = resp;
    for (auto& c : norm)
        if (c == '"' || c == '\'' || c == ',' || c == ';' || c == '[' ||
            c == ']' || c == '{' || c == '}' || c == '<' || c == '>')
            c = ' ';
    size_t i = 0;
    while (i < norm.size()) {
        while (i < norm.size() && isspace((unsigned char)norm[i])) i++;
        size_t j = i;
        while (j < norm.size() && !isspace((unsigned char)norm[j])) j++;
        if (j > i) add(norm.substr(i, j - i));
        i = j;
    }
    if (!out.empty()) return out;
    auto findField = [&](const std::string& name) -> std::string {
        size_t p = resp.find("\"" + name + "\"");
        if (p == std::string::npos) return "";
        p = resp.find(':', p + name.size() + 2);
        if (p == std::string::npos) return "";
        p++;
        while (p < resp.size() && (isspace((unsigned char)resp[p]) ||
                                   resp[p] == '"')) p++;
        size_t e = p;
        while (e < resp.size() &&
               (isalnum((unsigned char)resp[e]) || resp[e] == '.')) e++;
        return resp.substr(p, e - p);
    };
    std::string ip = findField("ip"), port = findField("port");
    if (!ip.empty() && !port.empty()) add(ip + ":" + port);
    return out;
}
// 从池里分配一个测活通过的代理（失效自动换下一个）；工作线程调用
static bool poolAllocate(std::string& out, std::string& err) {
    int deadTried = 0, fetchTried = 0;
    while (deadTried < 15) {
        if (g_batchCancel || g_singleAllocCancel) {
            err = "已取消";
            return false;
        }
        std::string cand;
        {
            std::lock_guard<std::mutex> lk(g_pool.mu);
            while (!g_pool.items.empty()) {
                cand = g_pool.items.front();
                g_pool.items.erase(g_pool.items.begin());
                std::string key = proxyKey(cand);
                bool used = false;
                for (auto& u : g_pool.used) if (u == key) used = true;
                if (!used) break;
                cand.clear();
            }
        }
        if (cand.empty()) {
            if (g_pool.mode != 2) {
                err = "代理池已用完（没有可分配的代理）：补充代理文本，或改用提取链接/单个代理";
                poolStatusPost();
                return false;
            }
            if (++fetchTried > 6) {
                err = "提取链接多次没取到新代理（可能额度用完或提取太频繁），稍等一会儿再试";
                poolStatusPost();
                return false;
            }
            std::string resp, ferr;
            if (!httpGetUrl(g_pool.extractUrl, resp, ferr)) {
                err = ferr;
                poolStatusPost();
                return false;
            }
            auto cands = parseExtractResponse(resp);
            if (cands.empty()) {
                std::string snippet = trimCopy(resp.substr(0, 80));
                blog("… 提取链接没返回代理" +
                     (snippet.empty() ? std::string() : "（返回：" + snippet + "）") +
                     "，再取一次");
                continue;
            }
            {
                std::lock_guard<std::mutex> lk(g_pool.mu);
                for (auto& c : cands) g_pool.items.push_back(c);
            }
            continue;
        }
        std::string eff; long long ms = 0;
        ProxySpec sp; std::string perr;
        parseProxy(cand, sp, perr);
        if (proxyAlive(cand, eff, ms)) {
            out = normalizeProxy(cand, eff);
            {
                std::lock_guard<std::mutex> lk(g_pool.mu);
                g_pool.used.push_back(proxyKey(cand));
            }
            blog("… 已分配代理 " + proxyDisplay(sp) + "（测活通过，延迟 " +
                 std::to_string(ms) + "ms）");
            poolStatusPost();
            return true;
        }
        deadTried++;
        {
            std::lock_guard<std::mutex> lk(g_pool.mu);
            g_pool.deadCount++;
            g_pool.used.push_back(proxyKey(cand));
        }
        blog("… 代理 " + proxyDisplay(sp) + " 测活失败（已失效），自动换下一个");
        poolStatusPost();
    }
    err = "连续多个代理测活失败：这批代理可能整体失效，换一批代理或检查网络";
    poolStatusPost();
    return false;
}
// 为一个账号定代理：账号自带优先（测活，失效且有池则换池里的）；
// 无自带则按来源分配（池/提取/单个/直连）。工作线程调用。
// 返回 false 时 err 为友好文案，调用方应让该号失败（绝不静默直连）。
// 电脑系统代理（注册表 Internet Settings，Clash 等开「系统代理」时写这里）。
// 手动填的代理优先；没填时自动用它。返回 http://host:port 或 socks5://…，无则空。
static std::string readSystemProxy() {
    HKEY hk;
    if (RegOpenKeyExW(HKEY_CURRENT_USER,
            L"Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
            0, KEY_READ, &hk) != ERROR_SUCCESS) return "";
    DWORD enable = 0, sz = sizeof(enable);
    RegQueryValueExW(hk, L"ProxyEnable", nullptr, nullptr,
                     (LPBYTE)&enable, &sz);
    wchar_t buf[1024] = {0};
    sz = sizeof(buf) - sizeof(wchar_t);
    LONG rc = RegQueryValueExW(hk, L"ProxyServer", nullptr, nullptr,
                               (LPBYTE)buf, &sz);
    RegCloseKey(hk);
    if (!enable || rc != ERROR_SUCCESS) return "";
    std::string s = trimCopy(wu8(buf));
    if (s.empty()) return "";
    if (s.find('=') != std::string::npos) { // http=a:1;https=b:2;socks=c:3
        std::string https, http, socks;
        size_t pos = 0;
        while (pos < s.size()) {
            size_t semi = s.find(';', pos);
            std::string seg = trimCopy(s.substr(pos,
                semi == std::string::npos ? std::string::npos : semi - pos));
            size_t eq = seg.find('=');
            if (eq != std::string::npos) {
                std::string k = seg.substr(0, eq), v = trimCopy(seg.substr(eq + 1));
                for (auto& c : k) c = (char)tolower((unsigned char)c);
                if (k == "https") https = v;
                else if (k == "http") http = v;
                else if (k == "socks") socks = v;
            }
            if (semi == std::string::npos) break;
            pos = semi + 1;
        }
        if (!https.empty()) return "http://" + https;
        if (!http.empty()) return "http://" + http;
        if (!socks.empty()) return "socks5://" + socks;
        return "";
    }
    if (s.find("://") != std::string::npos) return s;
    return "http://" + s; // Windows 系统代理默认 HTTP（Clash 混合端口兼容）
}
static bool resolveProxyForAccount(const std::string& ownProxy,
                                   std::string& out, std::string& err) {
    out.clear();
    std::string own = trimCopy(ownProxy);
    if (!own.empty()) {
        ProxySpec sp;
        if (!parseProxy(own, sp, err)) return false;
        std::string eff; long long ms = 0;
        if (proxyAlive(own, eff, ms)) {
            out = normalizeProxy(own, eff);
            blog("… 使用账号自带代理 " + proxyDisplay(sp) +
                 "（测活通过，延迟 " + std::to_string(ms) + "ms）");
            return true;
        }
        blog("… 账号自带代理 " + proxyDisplay(sp) + " 测活失败（已失效）" +
             (poolEnabled() ? "，自动从代理池换一个" : ""));
        if (poolEnabled()) return poolAllocate(out, err);
        err = "这个账号的代理已失效（真连 muse.ai 不通）：换一个代理，或配置代理池自动换";
        return false;
    }
    if (poolEnabled()) return poolAllocate(out, err);
    if (!g_pool.single.empty()) {
        std::string single, eff;
        bool tested, ok;
        {
            std::lock_guard<std::mutex> lk(g_pool.mu);
            single = g_pool.single;
            tested = g_pool.singleTested;
            ok = g_pool.singleOk;
            eff = g_pool.singleEff;
        }
        if (!tested) {
            long long ms = 0;
            ok = proxyAlive(single, eff, ms);
            {
                std::lock_guard<std::mutex> lk(g_pool.mu);
                g_pool.singleOk = ok;
                g_pool.singleEff = eff;
                g_pool.singleTested = true;
            }
            ProxySpec sp; std::string e;
            parseProxy(single, sp, e);
            blog(ok ? "… 全局代理 " + proxyDisplay(sp) + " 测活通过（延迟 " +
                          std::to_string(ms) + "ms），所有账号共用"
                    : "… 全局代理 " + proxyDisplay(sp) + " 测活失败（已失效）");
        }
        if (!ok) {
            err = "全局代理已失效（真连 muse.ai 不通）：换一个代理，或配置代理池自动分配";
            return false;
        }
        out = normalizeProxy(single, eff);
        return true;
    }
    // 没填手动代理：自动走电脑系统代理（主人定版，不用填）
    std::string sys = readSystemProxy();
    if (!sys.empty()) {
        ProxySpec sp; std::string e;
        if (parseProxy(sys, sp, e)) {
            std::string eff; long long ms = 0;
            if (proxyAlive(sys, eff, ms)) {
                out = normalizeProxy(sys, eff);
                blog("… 使用电脑系统代理 " + proxyDisplay(sp) +
                     "（测活通过，延迟 " + std::to_string(ms) + "ms）");
                return true;
            }
            err = "电脑系统代理 " + proxyDisplay(sp) +
                  " 连 muse.ai 不通：确认代理软件开着且系统代理已启用，或手动填代理";
            return false;
        }
    }
    blog("… 未填代理且电脑没开系统代理，直连 muse.ai");
    return true; // 无任何代理：直连
}
// 池中全部测活（测试按钮，文本池模式）：保留活的，剔除死的
static std::string poolTestAll() {
    std::vector<std::string> items;
    {
        std::lock_guard<std::mutex> lk(g_pool.mu);
        items = g_pool.items;
    }
    if (items.empty()) return "✗ 代理池是空的：先粘贴多行代理（一行一个）再测活。";
    if (items.size() > 50) {
        blog("… 代理池共 " + std::to_string(items.size()) +
             " 个，本次测活前 50 个");
        items.resize(50);
    }
    std::vector<std::string> alive;
    for (size_t i = 0; i < items.size(); i++) {
        std::string eff; long long ms = 0;
        ProxySpec sp; std::string e;
        parseProxy(items[i], sp, e);
        bool ok = proxyAlive(items[i], eff, ms);
        blog(std::string(ok ? "✓ " : "✗ ") + proxyDisplay(sp) +
             (ok ? " 可用，延迟 " + std::to_string(ms) + "ms" : " 已失效"));
        if (ok) alive.push_back(normalizeProxy(items[i], eff));
    }
    {
        std::lock_guard<std::mutex> lk(g_pool.mu);
        std::vector<std::string> rest;
        if (g_pool.items.size() > items.size())
            rest.assign(g_pool.items.begin() + items.size(),
                        g_pool.items.end());
        g_pool.items = alive;
        g_pool.items.insert(g_pool.items.end(), rest.begin(), rest.end());
        g_pool.deadCount += (int)items.size() - (int)alive.size();
    }
    poolStatusPost();
    return "✓ 代理池测活完成：" + std::to_string(alive.size()) + "/" +
           std::to_string(items.size()) + " 个可用，失效的已剔除，批量时逐号自动分配。";
}

// ------------------------------------------------------------ 流程
static void syncWorker(std::string server, std::string key, std::string label, int port, std::string proxy) {
    std::vector<Cookie> cookies; std::string err, note;
    std::string msg;
    if (!extractCookies(port, cookies, err))
        msg = "✗ " + err;
    else if (!syncToServer(server, key, label, cookies, err, note, proxy))
        msg = "✗ " + err;
    else
        msg = "✓ " + label + " " + note + "（" +
              std::to_string(cookies.size()) + " 条 cookie），登录态保存在本地回退容器。";
    if (g_proc.hProcess) {
        TerminateProcess(g_proc.hProcess, 0);
        CloseHandle(g_proc.hProcess); CloseHandle(g_proc.hThread);
        g_proc = {};
    }
    stopLocalProxy();
    setStatus(msg);
    PostMessageW(GetParent(g_btn), WM_SYNC_DONE, 0, 0);
}

static std::atomic<bool> g_guiBatchRunning{false};
static void onCancel();
static void setPlaceholder(const std::string& title, const std::string& body);
static void setBrowserTitle(const std::string& s); // 线程安全
static int upsertListRow(const std::string& label, const std::string& email,
                         const std::string& status, const std::string& msg);
static void lockInputs(bool lock) {
    for (HWND h : {g_server, g_key, g_label, g_proxy, g_test, g_open, g_show,
                   g_batchFile, g_batchPaste, g_testProxy,
                   g_modeBtn[0], g_modeBtn[1], g_modeBtn[2]})
        if (h) EnableWindow(h, !lock);
    if (g_cancel)
        EnableWindow(g_cancel,
                     (lock && g_state == 1) || g_guiBatchRunning.load());
}
static void resetIdle(const std::string& status) {
    g_state = 0;
    if (g_btn) {
        EnableWindow(g_btn, TRUE);
        SetWindowTextW(g_btn, u8w("登录并同步").c_str());
    }
    lockInputs(false);
    if (!status.empty() && g_status)
        SetWindowTextW(g_status, u8w(status).c_str());
}

// ------------------------------------------------------------ 内置浏览器 (WebView2)
// 最小 COM 声明：只用 vtable 索引调用，不依赖 WebView2 SDK 头文件。
// 索引按官方 WebView2.idl 顺序（IUnknown 占 0..2）：
//   Environment::CreateCoreWebView2Controller = 3
//   Controller::put_IsVisible=4, put_Bounds=6, Close=24, get_CoreWebView2=25
//   WebView::get_Source=4, Navigate=5
//   WebView2_2::get_CookieManager = 66
//   CookieManager::GetCookies = 5
//   CookieList::get_Count=3, GetValueAtIndex=4
//   Cookie::get_Name=3, get_Value=4, get_Domain=6, get_Expires=8
#if defined(__has_include)
#  if __has_include("webview2_loader_bytes.h")
#    include "webview2_loader_bytes.h"
#    define HAVE_EMBEDDED_WV2_LOADER 1
#  endif
#endif

static HWND g_browserWnd = nullptr;  // 命令行批量时的独立浏览器窗口
static HWND g_browserHost = nullptr; // GUI 右侧内嵌区域（子窗口）
static HWND g_wvHost = nullptr;      // 当前 WebView 的父窗口（二选一）
static void* g_wvEnv = nullptr;        // ICoreWebView2Environment
static void* g_wvController = nullptr; // ICoreWebView2Controller
static void* g_wvView = nullptr;       // ICoreWebView2
static bool g_useWebView = false;
static bool g_navDone=false; static int g_navRetries=0;
static bool g_cookieBusy = false;
static bool g_sessSnapshotDone = false;
static std::string g_initialSess;
static std::string g_loginServer, g_loginKey, g_loginProxy;
// 批量队列上下文（命令行 --batch / GUI 批量共用；GUI 时队列在工作线程，
// WebView 创建/关闭经消息封送到主线程，cookie 回调只存 cookie 不做同步）
static std::atomic<bool> g_batchActive{false};
static std::atomic<bool> g_batchDone{false};
static bool g_batchOk = false;
static bool g_batchCookiesReady = false; // 已抓到登录 cookie，待队列线程同步
static bool g_batchNoWebView = false;    // 环境创建失败，可回退容器
static std::vector<Cookie> g_batchCookies;
static std::string g_batchMsg, g_batchEmail, g_batchPassword;
static int g_batchFillTries = 0;
static const GUID IID_ExecScriptDone = {0x49511172,0xCC67,0x4BCA,{0x99,0x23,0x13,0x71,0x12,0xF4,0xC4,0xCC}};

static void** vtblOf(void* obj) { return *reinterpret_cast<void***>(obj); }
template <typename Fn>
static Fn vfn(void* obj, int idx) { return reinterpret_cast<Fn>(vtblOf(obj)[idx]); }
static ULONG comRelease(void* obj) {
    if (!obj) return 0;
    return vfn<ULONG(STDMETHODCALLTYPE*)(void*)>(obj, 2)(obj);
}
static HRESULT comQI(void* obj, const GUID& iid, void** out) {
    return vfn<HRESULT(STDMETHODCALLTYPE*)(void*, const GUID&, void**)>(obj, 0)(
        obj, iid, out);
}
static const GUID IID_IUnknown_ = {0x00000000,0x0000,0x0000,{0xC0,0x00,0x00,0x00,0x00,0x00,0x00,0x46}};
static const GUID IID_WV2_2 = {0x9E8F0CF8,0xE670,0x4B5E,{0xB2,0xBC,0x73,0xE0,0x61,0xE3,0x18,0x4C}};
static const GUID IID_EnvDone = {0x4E8A3389,0xC9D8,0x4BD2,{0xB6,0xB5,0x12,0x4F,0xEE,0x6C,0xC1,0x4D}};
static const GUID IID_CtrlDone = {0x6C4819F3,0xC9B7,0x4260,{0x81,0x27,0xC9,0xF5,0xBD,0xE7,0xF6,0x8C}};
static const GUID IID_CookiesDone = {0x5A4F5069,0x5C15,0x47C3,{0x86,0x46,0xF4,0xDE,0x1C,0x11,0x66,0x70}};
static const GUID IID_NavStarting = {0x9ADBE429,0xF36D,0x432B,{0x9D,0xDC,0xF8,0x88,0x1F,0xBD,0x76,0xE3}};
static const GUID IID_NavCompleted = {0xD33A35BF,0x1C49,0x4F98,{0x93,0xAB,0x00,0x6E,0x05,0x33,0xFE,0x1C}};
static const GUID IID_ContentLoading = {0x364471E7,0xF2BE,0x4910,{0xBD,0xBA,0xD7,0x20,0x77,0xD5,0x1C,0x4B}};
static const GUID IID_SourceChanged = {0x3C067F9F,0x5388,0x4772,{0x8B,0x48,0x79,0xF7,0xEF,0x1A,0xB3,0x7C}};
static const GUID IID_EnvOptions = {0x2FDE08A8,0x1E9A,0x4766,{0x8C,0x05,0x95,0xA9,0xCE,0xB9,0xD1,0xC5}};

// 通用完成回调对象（IUnknown + Invoke）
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
    static ULONG STDMETHODCALLTYPE AddRef(WvHandler* s) {
        return InterlockedIncrement(&s->ref);
    }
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
    explicit WvHandler(const GUID& i,
                       std::function<HRESULT(HRESULT, void*)> c)
        : vtbl(makeVtbl()), iid(i), cb(std::move(c)) {}
};

// ICoreWebView2EnvironmentOptions 自实现（代理走 AdditionalBrowserArguments）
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
    static ULONG STDMETHODCALLTYPE AddRef(WvEnvOptions* s) {
        return InterlockedIncrement(&s->ref);
    }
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
    static HRESULT STDMETHODCALLTYPE getArgs(WvEnvOptions* s, LPWSTR* v) {
        return dupStr(s->args, v);
    }
    static HRESULT STDMETHODCALLTYPE putArgs(WvEnvOptions* s, LPCWSTR v) {
        s->args = v ? v : L""; return S_OK;
    }
    static HRESULT STDMETHODCALLTYPE getLang(WvEnvOptions*, LPWSTR* v) {
        return dupStr(L"zh-CN", v);
    }
    static HRESULT STDMETHODCALLTYPE getTargetVer(WvEnvOptions*, LPWSTR* v) {
        // 空/NULL 的 TargetCompatibleBrowserVersion 会让环境创建报
        // E_INVALIDARG(0x80070057)，给官方最低兼容版本。
        return dupStr(L"86.0.622.0", v);
    }
    static HRESULT STDMETHODCALLTYPE putIgnore(WvEnvOptions*, LPCWSTR) { return S_OK; }
    static HRESULT STDMETHODCALLTYPE getBool(WvEnvOptions*, BOOL* v) {
        if (v) *v = FALSE; return S_OK;
    }
    static HRESULT STDMETHODCALLTYPE putBool(WvEnvOptions*, BOOL) { return S_OK; }
    static const void* makeVtbl() {
        static const void* v[] = {
            (const void*)&QI, (const void*)&AddRef, (const void*)&Release,
            (const void*)&getArgs, (const void*)&putArgs,      // AdditionalBrowserArguments
            (const void*)&getLang, (const void*)&putIgnore,    // Language
            (const void*)&getTargetVer, (const void*)&putIgnore, // TargetCompatibleBrowserVersion
            (const void*)&getBool, (const void*)&putBool};     // AllowSingleSignOn...
        return v;
    }
    WvEnvOptions() : vtbl(makeVtbl()) {}
};

using CreateEnvFn = HRESULT(STDMETHODCALLTYPE*)(PCWSTR, PCWSTR, void*, void*);
using GetVersionFn = HRESULT(STDMETHODCALLTYPE*)(PCWSTR, LPWSTR*);

static std::string g_wv2FailReason; // 内置浏览器不可用的确切原因（日志/提示用）
static CreateEnvFn loadWebView2Loader() {
    static CreateEnvFn fn = nullptr;
    static bool tried = false;
    if (tried) return fn;
    tried = true;
    std::string rtVer = webView2RuntimeVersion();
    logLine(std::string("内置浏览器检测：WebView2 运行时注册表版本 ") +
            (rtVer.empty() ? "未查到" : rtVer) +
#ifdef HAVE_EMBEDDED_WV2_LOADER
            "；登录器已内嵌 WebView2Loader 组件");
#else
            "；登录器未内嵌 WebView2Loader 组件（打包缺失）");
#endif
    std::vector<std::string> paths = {
        exeDir() + "\\WebView2Loader.dll",
        appDataDir() + "\\WebView2Loader.dll"};
#ifdef HAVE_EMBEDDED_WV2_LOADER
    {   // 嵌入的 loader 释放到 %LOCALAPPDATA%（单文件分发）；
        // 大小不一致（旧版残留/写坏）就覆盖，避免坏 dll 永久挡路
        ensureDir(appDataDir());
        std::string dst = paths[1];
        WIN32_FILE_ATTRIBUTE_DATA fad{};
        bool same = GetFileAttributesExW(u8w(dst).c_str(),
                        GetFileExInfoStandard, &fad) &&
                    fad.nFileSizeLow == sizeof(kWebView2LoaderDll) &&
                    fad.nFileSizeHigh == 0;
        if (!same) {
            FILE* f = _wfopen(u8w(dst).c_str(), L"wb");
            if (f) {
                fwrite(kWebView2LoaderDll, 1, sizeof(kWebView2LoaderDll), f);
                fclose(f);
            } else {
                logLine("内置浏览器检测：WebView2Loader.dll 释放失败 " + dst);
            }
        }
    }
#endif
    for (auto& p : paths) {
        if (!fileExists(p)) {
            logLine("内置浏览器检测：无 loader 文件 " + p);
            continue;
        }
        HMODULE m = LoadLibraryW(u8w(p).c_str());
        if (!m) {
            logLine("内置浏览器检测：loader 加载失败（错误码 " +
                    std::to_string(GetLastError()) + "）" + p);
            continue;
        }
        auto ver = (GetVersionFn)GetProcAddress(
            m, "GetAvailableCoreWebView2BrowserVersionString");
        LPWSTR v = nullptr;
        HRESULT hr = ver ? ver(nullptr, &v) : E_NOINTERFACE;
        if (FAILED(hr) || !v) {
            char hex[16]; snprintf(hex, sizeof(hex), "0x%08lX", (unsigned long)hr);
            logLine(std::string("内置浏览器检测：loader 在但查不到 WebView2 运行时"
                                "（HRESULT ") + hex + "）" + p);
            continue;
        }
        std::string verStr = wu8(v);
        CoTaskMemFree(v);
        fn = (CreateEnvFn)GetProcAddress(
            m, "CreateCoreWebView2EnvironmentWithOptions");
        if (fn) {
            logLine("内置浏览器检测：可用，WebView2 运行时版本 " + verStr);
            return fn;
        }
        logLine("内置浏览器检测：loader 缺 CreateCoreWebView2EnvironmentWithOptions " + p);
    }
#ifndef HAVE_EMBEDDED_WV2_LOADER
    g_wv2FailReason = "登录器缺少内嵌的 WebView2Loader 组件（打包问题，"
                      "与这台电脑有没有浏览器无关），请下载新版登录器";
#else
    g_wv2FailReason = rtVer.empty()
        ? "系统未检测到 WebView2 运行时（注册表无版本记录）"
        : "WebView2 运行时在（" + rtVer + "）但 loader 加载失败，详见日志";
#endif
    logLine("内置浏览器不可用：" + g_wv2FailReason + "；改用系统 Edge/Chrome 隔离窗口");
    return nullptr;
}

// 主线程调用：关 WebView；GUI 时右侧区域回到占位提示，命令行时关独立窗口
static void closeWebView() {
    // 先摘全局指针防重入/异步回调再碰旧对象。取消时曾在此崩溃退出
    // (0xc0000005)：导航/cookie 异步回调仍持有 view/env，同步 Release
    // 后回调悬空。改为只 Close controller，view/controller/env 故意
    // 不 Release（每号一份小泄漏，进程退出回收），换取消不崩。
    g_wvView = nullptr; g_wvController = nullptr; g_wvEnv = nullptr;
    if (g_wvHost) { KillTimer(g_wvHost, 1); KillTimer(g_wvHost, 2); }
    // 不调用 controller->Close()：真机崩溃偏移反汇编确认死在该虚调用
    // (call *0xc0(vtbl)，浏览器进程已死时 controller 失效)。改为只隐藏
    // WebView2 子窗口，COM 对象全部泄漏待进程退出回收，取消不再崩。
    if (g_browserHost)
        EnumChildWindows(g_browserHost,
            [](HWND child, LPARAM) -> BOOL {
                ShowWindow(child, SW_HIDE);
                return TRUE;
            }, 0);
    if (g_browserWnd) { DestroyWindow(g_browserWnd); g_browserWnd = nullptr; }
    g_wvHost = nullptr;
    g_useWebView = false;
    g_cookieBusy = false;
    stopLocalProxy();
    if (g_browserHost) InvalidateRect(g_browserHost, nullptr, TRUE);
}

static void syncCookiesAndClose(std::vector<Cookie> cookies) {
    g_state = 2;
    lockInputs(true);
    EnableWindow(g_btn, FALSE);
    SetWindowTextW(g_btn, u8w("同步中…").c_str());
    SetWindowTextW(g_status, u8w("检测到登录，正在同步…").c_str());
    logLine("… 检测到 " + g_curLabel + " 已登录，正在同步到服务器账号池");
    std::string server = g_loginServer, key = g_loginKey,
                label = g_curLabel, proxy = g_loginProxy;
    std::thread([server, key, label, proxy, cookies]() {
        std::string err, note;
        std::string msg = syncToServer(server, key, label, cookies, err, note, proxy)
            ? "✓ " + label + " " + note + "（" +
              std::to_string(cookies.size()) + " 条 cookie），登录态保存在本地内置浏览器。"
            : "✗ " + err;
        setStatus(msg);
        PostMessageW(g_mainWnd, WM_SYNC_DONE, 0, 0);
    }).detach();
}

// 批量自动填邮箱/密码（ExecuteScript vtable 29）；验证码/Google 仍需人工。
static void webViewAutofill() {
    if (!g_wvView || g_batchEmail.empty() || g_batchFillTries >= 8) return;
    g_batchFillTries++;
    auto esc = [](std::string v) {
        std::string o;
        for (char c : v) {
            if (c == '\\' || c == '\'') o += '\\';
            if (c == '\n' || c == '\r') continue;
            o += c;
        }
        return o;
    };
    std::string js =
        "(function(){function set(el,v){if(!el||!v||el.value)return;"
        "var d=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value');"
        "d.set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));"
        "el.dispatchEvent(new Event('change',{bubbles:true}));}"
        "set(document.querySelector('input[type=email],input[name*=email i],input[autocomplete*=email]'),'" +
        esc(g_batchEmail) + "');"
        "set(document.querySelector('input[type=password]'),'" +
        esc(g_batchPassword) + "');})()";
    auto* handler = new WvHandler(IID_ExecScriptDone,
        [](HRESULT, void*) -> HRESULT { return S_OK; });
    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPCWSTR, void*)>(g_wvView, 29)(
        g_wvView, u8w(js).c_str(), handler);
    handler->Release(handler);
}

// 取 cookie；manual=true 为用户点「登录完成，同步」，
// 否则轮询：hatch_sess 出现且与打开时快照不同（新登录/换号）才自动同步，
// 避免把过期旧 cookie 当新登录同步掉。
static void requestWebViewCookies(bool manual) {
    if (!g_wvView || g_cookieBusy || g_state != 1) return;
    void* view2 = nullptr;
    if (FAILED(comQI(g_wvView, IID_WV2_2, &view2)) || !view2) return;
    void* mgr = nullptr;
    HRESULT hr = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void**)>(view2, 66)(
        view2, &mgr);
    comRelease(view2);
    if (FAILED(hr) || !mgr) return;
    g_cookieBusy = true;
    auto* handler = new WvHandler(IID_CookiesDone,
        [manual, mgr](HRESULT hr2, void* list) -> HRESULT {
            g_cookieBusy = false;
            comRelease(mgr);
            if (g_state != 1 && !g_batchActive) return S_OK; // 已取消，丢弃
            std::vector<Cookie> cookies;
            if (SUCCEEDED(hr2) && list) {
                UINT count = 0;
                vfn<HRESULT(STDMETHODCALLTYPE*)(void*, UINT*)>(list, 3)(list, &count);
                for (UINT i = 0; i < count; i++) {
                    void* c = nullptr;
                    if (FAILED(vfn<HRESULT(STDMETHODCALLTYPE*)(void*, UINT, void**)>(
                            list, 4)(list, i, &c)) || !c) continue;
                    auto getStr = [&](int idx) {
                        LPWSTR s = nullptr;
                        std::string out;
                        if (SUCCEEDED(vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPWSTR*)>(
                                c, idx)(c, &s)) && s) {
                            out = wu8(s); CoTaskMemFree(s);
                        }
                        return out;
                    };
                    Cookie ck;
                    ck.name = getStr(3); ck.value = getStr(4);
                    std::string domain = getStr(6);
                    double exp = -1;
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, double*)>(c, 8)(c, &exp);
                    if (exp > 0) ck.expires = (long long)exp;
                    comRelease(c);
                    if (!ck.name.empty() &&
                        (domain.find("muse.ai") != std::string::npos ||
                         ck.name.rfind("hatch", 0) == 0))
                        cookies.push_back(ck);
                }
            }
            std::string sess;
            for (auto& c : cookies) if (c.name == "hatch_sess") sess = c.value;
            if (g_batchActive) {
                if (sess.empty()) return S_OK; // 还没登录，继续轮询等人工完成
                // 只存 cookie，同步由队列线程做（不在 UI 线程做网络请求）
                g_batchCookies = cookies;
                g_batchCookiesReady = true;
                g_batchDone = true;
                return S_OK;
            }
            if (!g_sessSnapshotDone) {
                g_sessSnapshotDone = true;
                g_initialSess = sess;
                if (!manual) return S_OK; // 先记快照，下一轮再判新登录
            }
            if (sess.empty()) {
                if (manual)
                    setStatus("✗ 还没检测到登录：请在右侧内置浏览器里登录 muse.ai（看到聊天界面）后再点同步。");
                return S_OK;
            }
            if (!manual && sess == g_initialSess) return S_OK; // 旧登录态，等手动/换号
            syncCookiesAndClose(cookies);
            return S_OK;
        });
    hr = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPCWSTR, void*)>(mgr, 5)(
        mgr, L"https://muse.ai/", handler);
    handler->Release(handler);
    if (FAILED(hr)) { g_cookieBusy = false; comRelease(mgr); }
}

static int S(int v);
static HFONT makeFont(int px, int weight);
// 右侧区域占位提示（未登录 / 无 WebView2 回退说明等），主线程设置
static std::string g_placeholderTitle = "内置浏览器";
static std::string g_placeholderBody =
    "在左侧填好服务地址和 API Key，点「登录并同步」，\n"
    "这里会打开 muse.ai 登录页，登录后自动同步到账号池。";
static void setPlaceholder(const std::string& title, const std::string& body) {
    g_placeholderTitle = title;
    g_placeholderBody = body;
    if (g_browserHost) InvalidateRect(g_browserHost, nullptr, TRUE);
}
static void paintPlaceholder(HWND hwnd) {
    PAINTSTRUCT ps;
    HDC dc = BeginPaint(hwnd, &ps);
    RECT rc; GetClientRect(hwnd, &rc);
    HBRUSH bg = CreateSolidBrush(RGB(0x23, 0x24, 0x28));
    FillRect(dc, &rc, bg); DeleteObject(bg);
    HPEN pen = CreatePen(PS_SOLID, 1, RGB(0x33, 0x34, 0x3A));
    HGDIOBJ op = SelectObject(dc, pen);
    HGDIOBJ ob = SelectObject(dc, GetStockObject(NULL_BRUSH));
    RoundRect(dc, rc.left, rc.top, rc.right, rc.bottom, S(16), S(16));
    SelectObject(dc, op); SelectObject(dc, ob); DeleteObject(pen);
    int cx = (rc.left + rc.right) / 2;
    int cy = (rc.top + rc.bottom) / 2;
    int r = S(34);
    HBRUSH orange = CreateSolidBrush(RGB(0xF0, 0x6A, 0x1A));
    HGDIOBJ oo = SelectObject(dc, orange);
    HGDIOBJ opn = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, cx - r, cy - S(120), cx + r, cy - S(120) + 2 * r);
    SelectObject(dc, oo); SelectObject(dc, opn); DeleteObject(orange);
    SetBkMode(dc, TRANSPARENT);
    HFONT mf = makeFont(34, FW_BOLD);
    HGDIOBJ of = SelectObject(dc, mf);
    SetTextColor(dc, RGB(255, 255, 255));
    RECT mr = {cx - r, cy - S(120), cx + r, cy - S(120) + 2 * r};
    DrawTextW(dc, L"M", -1, &mr, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    SelectObject(dc, of); DeleteObject(mf);
    HFONT tf = makeFont(21, FW_SEMIBOLD);
    of = SelectObject(dc, tf);
    SetTextColor(dc, RGB(0xF2, 0xF3, 0xF5));
    RECT tr = {rc.left + S(40), cy - S(36), rc.right - S(40), cy + S(4)};
    DrawTextW(dc, u8w(g_placeholderTitle).c_str(), -1, &tr,
              DT_CENTER | DT_WORDBREAK);
    SelectObject(dc, of); DeleteObject(tf);
    HFONT bf = makeFont(14, FW_NORMAL);
    of = SelectObject(dc, bf);
    SetTextColor(dc, RGB(0xC3, 0xC9, 0xD1));
    RECT br = {rc.left + S(60), cy + S(12), rc.right - S(60), cy + S(120)};
    DrawTextW(dc, u8w(g_placeholderBody).c_str(), -1, &br,
              DT_CENTER | DT_WORDBREAK);
    SelectObject(dc, of); DeleteObject(bf);
    EndPaint(hwnd, &ps);
}
// WebView 父窗口过程：GUI 时是右侧子窗口，命令行批量时是独立顶层窗口
static LRESULT CALLBACK BrowserWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_SIZE:
            if (g_wvController && hwnd == g_wvHost) {
                RECT rc; GetClientRect(hwnd, &rc);
                vfn<HRESULT(STDMETHODCALLTYPE*)(void*, RECT)>(g_wvController, 6)(
                    g_wvController, rc);
            }
            return 0;
        case WM_PAINT:
            if (hwnd == g_browserHost && !g_wvController) {
                paintPlaceholder(hwnd);
                return 0;
            }
            // WebView 子窗口自己画；父窗口只校验区域，绝不刷背景盖住它
            ValidateRect(hwnd, nullptr);
            return 0;
        case WM_ERASEBKGND:
            return 1; // 背景由占位绘制/WebView 负责，擦除会盖黑画面
        case WM_TIMER:
            if (wp == 1) {
                if (g_batchActive) webViewAutofill();
                requestWebViewCookies(false);
            }
            if (wp == 2 && !g_navDone && g_wvView) {
                // 先查当前 Source：页面其实已到 muse.ai（完成事件可能
                // 因 SPA 长连接迟迟不触发）就判成功，绝不误取消。
                LPWSTR src = nullptr;
                std::string cur;
                if (SUCCEEDED(vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPWSTR*)>(
                        g_wvView, 4)(g_wvView, &src)) && src) {
                    cur = wu8(src); CoTaskMemFree(src);
                }
                if (cur.find("muse.ai") != std::string::npos) {
                    g_navDone = true; KillTimer(hwnd, 2);
                    logLine("内置浏览器页面已到达 " + cur +
                            "（完成事件未到，按 Source 判定加载中，不取消）");
                    setStatus("… muse.ai 页面加载中，请在右侧登录，登录后自动同步。");
                } else if (g_navRetries < 1) {
                    g_navRetries++;
                    logLine("内置浏览器导航超时（25秒无完成事件，当前 Source=" +
                            (cur.empty() ? std::string("空") : cur) +
                            "），自动重试一次");
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPCWSTR)>(g_wvView, 5)(g_wvView, L"https://muse.ai");
                    SetTimer(hwnd, 2, 25000, nullptr);
                } else {
                    // 不再自动取消：保持窗口打开让主人看画面/手动取消，
                    // 避免页面其实在加载却被看门狗掐掉。
                    KillTimer(hwnd, 2);
                    logLine("内置浏览器导航仍无完成事件（当前 Source=" +
                            (cur.empty() ? std::string("空") : cur) +
                            "），保持窗口打开不自动取消；请看右侧画面，"
                            "或检查电脑系统代理后手动取消重试");
                    setStatus("… muse.ai 打开较慢，窗口保持打开；若右侧无画面，请检查系统代理后取消重试。");
                }
            }
            return 0;
        case WM_CLOSE: // 只有命令行独立窗口会收到
            if (g_batchActive) {
                g_batchOk = false; g_batchDone = true;
                g_batchMsg = "浏览器窗口被关闭，已跳过这个账号";
                closeWebView();
            }
            else if (g_state == 1) onCancel();
            else closeWebView();
            return 0;
        case WM_DESTROY:
            if (hwnd == g_browserWnd) g_browserWnd = nullptr;
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static std::string g_openErr; // openEmbeddedBrowser 硬错误文案（代理等）
static bool openContainerLogin(const std::string& label,
                               const std::string& proxy, std::string& err);
// 内置浏览器创建失败（异步）时的统一处理：批量标记可回退容器；
// 单号登录直接回退隔离容器并在右侧明确注明这是回退。
static std::string hrHex(HRESULT hr){char b[16];snprintf(b,sizeof(b),"0x%08lX",(unsigned long)hr);return b;}
static void onWebViewCreateFailed(HRESULT hr = S_OK) {
    if (FAILED(hr)) { g_wv2FailReason = "WebView2 创建失败 HRESULT " + hrHex(hr); logLine("内置浏览器创建失败：" + g_wv2FailReason); }
    closeWebView();
    if (g_batchActive) {
        g_batchNoWebView = true;
        g_batchMsg = "内置浏览器打不开（系统可能缺 WebView2 运行时）";
        g_batchDone = true;
        return;
    }
    if (g_state != 1) return;
    std::string err;
    if (openContainerLogin(g_curLabel, g_loginProxy, err)) {
        setPlaceholder("已改用系统浏览器隔离窗口",
            "内置浏览器（WebView2）没能打开，原因见左侧日志。\n"
            "已自动改用系统 Edge/Chrome 的隔离窗口登录 muse.ai，\n"
            "登录后回到本窗口点「登录完成，同步」即可，效果一样。");
        setStatus("… 内置浏览器打不开，已回退隔离容器窗口登录，登录后回来点「登录完成，同步」。");
        logLine("… 内置浏览器（WebView2）创建失败，已回退隔离容器（外部 Edge/Chrome 窗口）");
    } else {
        setPlaceholder("内置浏览器打不开",
            "系统可能缺 Microsoft Edge WebView2 运行时，\n"
            "回退容器也没能打开。请安装 Edge 或 WebView2 运行时后重试。");
        setStatus("✗ " + err);
        upsertListRow(g_curLabel, "", "fail", err);
        resetIdle("");
    }
}
// 打开内置浏览器登录（主线程调用）。GUI 时嵌入右侧区域，命令行批量时
// 开独立窗口。返回 1 成功；0 无 loader/运行时（调用方回退容器）；
// -1 硬错误（如代理格式不对，文案在 g_openErr，绝不静默直连）。
static int openEmbeddedBrowser(HINSTANCE hi, const std::string& label,
                               const std::string& proxy) {
    g_openErr.clear();
    std::string proxyArg, perr;
    if (!browserProxyArg(proxy, proxyArg, perr)) {
        g_openErr = perr;
        return -1;
    }
    // 电脑系统代理（回环/与注册表一致）：WebView2 默认就跟随系统代理，
    // 不要再传 --proxy-server——真机 v0.3.10/0.3.11 传了（http:// 与裸
    // host:port 都试过）环境创建同步报 E_INVALIDARG(0x80070057)。
    // 非系统手动代理才传参数。
    bool proxyIsSystem = false;
    std::string origProxyArg = proxyArg;
    if (!proxyArg.empty()) {
        ProxySpec sp; std::string pe;
        proxyIsSystem = parseProxy(proxy, sp, pe) &&
            (sp.host == "127.0.0.1" || sp.host == "localhost" ||
             normalizeProxy(proxy, sp.scheme) ==
                 normalizeProxy(readSystemProxy(), sp.scheme));
        if (proxyIsSystem) {
            // 真机验证：WebView2 不会自动跟随系统代理（v0.3.13 不传参数
            // 导航超时），必须显式传 --proxy-server；此前 0x80070057 是
            // options 的 Language/TargetVersion 为空所致，与代理参数无关。
            logLine("… 走电脑系统代理（显式传 --proxy-server 参数）");
        }
    }
    CreateEnvFn createEnv = loadWebView2Loader();
    if (!createEnv) { stopLocalProxy(); return 0; }
    static bool classReg = false;
    if (!classReg) {
        WNDCLASSW wc{};
        wc.lpfnWndProc = BrowserWndProc; wc.hInstance = hi;
        wc.lpszClassName = L"MuseLoginBrowser";
        wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
        wc.hIcon = LoadIconW(hi, MAKEINTRESOURCEW(1));
        wc.hbrBackground = CreateSolidBrush(RGB(0x23, 0x24, 0x28));
        RegisterClassW(&wc);
        classReg = true;
    }
    if (g_guiMode) {
        if (!g_browserHost) { stopLocalProxy(); return 0; }
        g_wvHost = g_browserHost;
        setPlaceholder("正在打开内置浏览器…",
                       "正在为账号 " + label + " 打开 muse.ai 登录页");
        setBrowserTitle("内置浏览器 · muse.ai · " + label);
    } else {
        int bw = MulDiv(1100, g_dpi, 96), bh = MulDiv(800, g_dpi, 96);
        int x = (GetSystemMetrics(SM_CXSCREEN) - bw) / 2;
        int y = (GetSystemMetrics(SM_CYSCREEN) - bh) / 2;
        g_browserWnd = CreateWindowExW(0, L"MuseLoginBrowser",
            u8w("登录 muse.ai（内置浏览器 · " + label + "）").c_str(),
            WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, x, y, bw, bh, nullptr, nullptr, hi, nullptr);
        if (!g_browserWnd) { stopLocalProxy(); return 0; }
        g_wvHost = g_browserWnd;
        ShowWindow(g_browserWnd, SW_SHOWNORMAL);
        UpdateWindow(g_browserWnd);
    }
    wchar_t la[MAX_PATH]; DWORD lan = GetEnvironmentVariableW(L"LOCALAPPDATA", la, MAX_PATH);
    std::string userData = (lan > 0 && lan < MAX_PATH)
        ? wu8(std::wstring(la)) + "\\MuseLogin\\wv2\\" + label
        : appDataDir() + "\\profiles-webview2\\" + label;
    ensureDir(userData);
    auto* options = new WvEnvOptions();
    options->args = u8w(std::string("--disable-gpu --no-first-run") +
                        (proxyArg.empty() ? "" : " --proxy-server=" + proxyArg));
    g_sessSnapshotDone = false;
    g_initialSess.clear();
    auto* envHandler = new WvHandler(IID_EnvDone,
        [](HRESULT hr, void* env) -> HRESULT {
            if (FAILED(hr) || !env || !g_wvHost) {
                onWebViewCreateFailed(FAILED(hr) ? hr : E_FAIL);
                return S_OK;
            }
            g_wvEnv = env;
            auto* ctrlHandler = new WvHandler(IID_CtrlDone,
                [](HRESULT hr2, void* ctrl) -> HRESULT {
                    if (FAILED(hr2) || !ctrl || !g_wvHost) {
                        onWebViewCreateFailed(FAILED(hr2) ? hr2 : E_FAIL);
                        return S_OK;
                    }
                    g_wvController = ctrl;
                    RECT rc; GetClientRect(g_wvHost, &rc);
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, RECT)>(ctrl, 6)(ctrl, rc);
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL)>(ctrl, 4)(ctrl, TRUE);
                    void* view = nullptr;
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void**)>(ctrl, 25)(
                        ctrl, &view);
                    g_wvView = view;
                    logLine("内置浏览器已创建，区域 " +
                            std::to_string(rc.right - rc.left) + "x" +
                            std::to_string(rc.bottom - rc.top) +
                            "，开始导航 muse.ai");
                    if (view) {
                        // 导航事件日志：Invoke(sender,args)，借 WvHandler 第二参
                        auto* navStart = new WvHandler(IID_NavStarting,
                            [](HRESULT, void* args) -> HRESULT {
                                LPWSTR uri = nullptr;
                                if (args) vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPWSTR*)>(args, 3)(args, &uri);
                                logLine(std::string("内置浏览器导航开始：") +
                                        (uri ? wu8(uri) : std::string("?")));
                                if (uri) CoTaskMemFree(uri);
                                return S_OK;
                            });
                        long long tok = 0;
                        HRESULT hrNs = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void*, long long*)>(view, 7)(view, navStart, &tok);
                        if (FAILED(hrNs)) logLine("导航开始事件注册失败 HRESULT " + hrHex(hrNs));
                        auto* navDone = new WvHandler(IID_NavCompleted,
                            [](HRESULT, void* args) -> HRESULT {
                                BOOL ok = FALSE; int err = -1;
                                if (args) {
                                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL*)>(args, 3)(args, &ok);
                                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, int*)>(args, 4)(args, &err);
                                }
                                if (ok) { g_navDone = true; if (g_wvHost) KillTimer(g_wvHost, 2); }
                                logLine(ok ? "内置浏览器导航完成：页面已加载"
                                           : "内置浏览器导航失败：WebErrorStatus=" +
                                                 std::to_string(err) +
                                                 "（查代理/网络后重试）");
                                return S_OK;
                            });
                        HRESULT hrNc = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void*, long long*)>(view, 15)(view, navDone, &tok);
                        if (FAILED(hrNc)) logLine("导航完成事件注册失败 HRESULT " + hrHex(hrNc));
                        auto* prog = new WvHandler(IID_ContentLoading,
                            [](HRESULT, void*) -> HRESULT {
                                if (!g_navDone) {
                                    g_navDone = true;
                                    if (g_wvHost) KillTimer(g_wvHost, 2);
                                    logLine("内置浏览器内容加载中（ContentLoading），页面已出，停止看门狗");
                                }
                                return S_OK;
                            });
                        HRESULT hrCl = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void*, long long*)>(view, 9)(view, prog, &tok);
                        if (FAILED(hrCl)) logLine("内容加载事件注册失败 HRESULT " + hrHex(hrCl));
                        auto* srcCh = new WvHandler(IID_SourceChanged,
                            [](HRESULT, void*) -> HRESULT {
                                LPWSTR u = nullptr; std::string cur;
                                if (g_wvView && SUCCEEDED(vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPWSTR*)>(g_wvView, 4)(g_wvView, &u)) && u) { cur = wu8(u); CoTaskMemFree(u); }
                                if (cur.find("muse.ai") != std::string::npos && !g_navDone) {
                                    g_navDone = true;
                                    if (g_wvHost) KillTimer(g_wvHost, 2);
                                    logLine("内置浏览器 Source 已到 " + cur + "，停止看门狗");
                                }
                                return S_OK;
                            });
                        HRESULT hrSc = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void*, long long*)>(view, 11)(view, srcCh, &tok);
                        if (FAILED(hrSc)) logLine("SourceChanged 事件注册失败 HRESULT " + hrHex(hrSc));
                        HRESULT hrNav = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPCWSTR)>(view, 5)(
                            view, L"https://muse.ai");
                        if (FAILED(hrNav))
                            logLine("内置浏览器导航调用失败 HRESULT " + hrHex(hrNav));
                    } else {
                        logLine("内置浏览器取 CoreWebView2 失败，无画面");
                    }
                    SetTimer(g_wvHost, 1, 3000, nullptr);
                    g_navDone=false; g_navRetries=0; SetTimer(g_wvHost, 2, 25000, nullptr);
                    return S_OK;
                });
            HRESULT hr3 = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, HWND, void*)>(
                env, 3)(env, g_wvHost, ctrlHandler);
            ctrlHandler->Release(ctrlHandler);
            if (FAILED(hr3)) onWebViewCreateFailed(hr3);
            return S_OK;
        });
    if (!origProxyArg.empty())
        logLine("… 内置浏览器代理参数 --proxy-server=" + origProxyArg +
                (proxyIsSystem ? "（系统代理）" : ""));
    HRESULT hr = createEnv(nullptr, u8w(userData).c_str(),
                           (void*)options, envHandler);
    if (FAILED(hr)) {
        // 带 options 创建失败（如 0x80070057）：改走官方环境变量传参 +
        // 空 options + 新数据目录重试（同目录换参数会被拒绝）。
        // 代理参数经 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 传入，
        // 系统代理也显式传，确保不静默直连。
        std::string envArgs = "--disable-gpu";
        if (!origProxyArg.empty())
            envArgs += " --proxy-server=" + origProxyArg;
        logLine("内置浏览器环境创建同步失败 HRESULT " + hrHex(hr) +
                "，改环境变量传参重试：" + envArgs);
        SetEnvironmentVariableW(L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                                u8w(envArgs).c_str());
        std::string retryData = userData + "-retry";
        ensureDir(retryData);
        hr = createEnv(nullptr, u8w(retryData).c_str(), nullptr, envHandler);
    }
    if (FAILED(hr) && origProxyArg.empty()) {
        logLine("内置浏览器环境创建同步失败 HRESULT " + hrHex(hr) + "，换默认数据目录重试");
        SetEnvironmentVariableW(L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", nullptr);
        hr = createEnv(nullptr, nullptr, nullptr, envHandler);
    }
    // handler/options 不提前 Release：异步回调前由 loader 持有引用不保证，
    // 提前释放会在回调时悬空；小对象泄漏可接受，进程退出回收。
    if (FAILED(hr)) {
        g_wv2FailReason = "WebView2 环境创建失败 HRESULT " + hrHex(hr);
        logLine("内置浏览器不可用：" + g_wv2FailReason);
        if (g_browserWnd) { DestroyWindow(g_browserWnd); g_browserWnd = nullptr; }
        g_wvHost = nullptr;
        stopLocalProxy();
        return 0;
    }
    g_useWebView = true;
    return 1;
}

static void onCancel() {
    if (g_guiBatchRunning) {
        if (!g_batchCancel.exchange(true)) {
            logLine("… 正在取消批量队列：当前账号处理完/超时后停止，剩余账号不再登录");
            SetWindowTextW(g_status,
                u8w("正在取消批量队列，请稍等…").c_str());
            EnableWindow(g_cancel, FALSE);
        }
        return;
    }
    if (g_singleAllocPendingFwd) {
        g_singleAllocCancel = true;
        g_singleAllocPendingFwd = false;
        upsertListRow(g_curLabel, "", "fail", "已取消");
        logLine("… 已取消 " + g_curLabel + "（代理分配阶段）");
        resetIdle("已取消。改好配置再点「登录并同步」。");
        return;
    }
    if (g_state != 1) return;
    g_state = 0; // 先置空闲，关浏览器期间的异步回调全部丢弃
    if (g_useWebView || g_browserWnd) closeWebView();
    if (g_proc.hProcess) {
        TerminateProcess(g_proc.hProcess, 0);
        CloseHandle(g_proc.hProcess); CloseHandle(g_proc.hThread);
        g_proc = {};
    }
    stopLocalProxy();
    setPlaceholder("内置浏览器",
        "在左侧填好服务地址和 API Key，点「登录并同步」，\n"
        "这里会打开 muse.ai 登录页，登录后自动同步到账号池。");
    setBrowserTitle("内置浏览器 · muse.ai");
    upsertListRow(g_curLabel, "", "fail", "已取消");
    logLine("… 已取消 " + g_curLabel + " 的登录");
    resetIdle("已取消。改好配置再点「登录并同步」。");
}
// 回退：隔离 Edge/Chrome 容器（外部窗口）+ CDP。仅无 WebView2 时使用。
static bool openContainerLogin(const std::string& label,
                               const std::string& proxy, std::string& err) {
    std::string proxyArg, perr;
    if (!browserProxyArg(proxy, proxyArg, perr)) { err = perr; return false; }
    std::string browser = findBrowser();
    if (browser.empty()) {
        stopLocalProxy();
        err = "这台电脑没装 Edge/Chrome，内置浏览器也打不开：请安装 Microsoft Edge 后重试";
        return false;
    }
    std::string profile = profileDir(label);
    g_port = freePort();
    g_curLabel = label;
    std::wstring cmd = L"\"" + u8w(browser) + L"\" --user-data-dir=\"" +
        u8w(profile) + L"\" --remote-debugging-port=" +
        std::to_wstring(g_port) +
        L" --remote-allow-origins=* --no-first-run --no-default-browser-check ";
    if (!proxyArg.empty()) cmd += L"--proxy-server=" + u8w(proxyArg) + L" ";
    cmd += L"https://muse.ai";
    STARTUPINFOW si{}; si.cb = sizeof(si);
    if (!CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE, 0,
                        nullptr, nullptr, &si, &g_proc)) {
        stopLocalProxy();
        err = "回退容器启动失败：请确认 Edge/Chrome 能正常打开，再重试";
        return false;
    }
    return true;
}
static void onOpenWorkbench() {
    std::string server = normalizeServer(getText(g_server));
    if (server.empty()) {
        SetWindowTextW(g_status, u8w("先填服务地址，再打开工作台。").c_str());
        SetFocus(g_server); return;
    }
    SetWindowTextW(g_server, u8w(server).c_str());
    ShellExecuteW(nullptr, L"open", u8w(server).c_str(), nullptr, nullptr,
                  SW_SHOWNORMAL);
}
static void onTestConnection(HWND hwnd) {
    std::string server = normalizeServer(getText(g_server));
    std::string key = trimCopy(getText(g_key));
    if (server.empty() || key.empty()) {
        SetWindowTextW(g_status, u8w("测试连接要先填服务地址和 API Key。").c_str());
        SetFocus(server.empty() ? g_server : g_key); return;
    }
    SetWindowTextW(g_server, u8w(server).c_str());
    EnableWindow(g_test, FALSE);
    SetWindowTextW(g_test, u8w("测试中…").c_str());
    SetWindowTextW(g_status, u8w("正在测试连接…").c_str());
    logLine("… 正在测试连接 " + server);
    std::thread([hwnd, server, key]() {
        std::string resp;
        int code = httpRequest(server, key, L"GET", "/admin/accounts", "", resp);
        std::string msg;
        if (code == 200) msg = "✓ 连接正常，API Key 有效，可以上号。";
        else if (code == 401 || code == 403)
            msg = "✗ 服务器通了，但 API Key 不对：请填工作台的管理密钥。";
        else if (code == 0)
            msg = "✗ 连不上服务器：检查服务地址、端口和网络，服务器是否在运行。";
        else if (code == 404)
            msg = "✗ 服务器上找不到账号池接口：服务地址可能填错，或服务器版本太旧。";
        else if (code >= 500)
            msg = "✗ 服务器内部出错：稍等一会儿再试，一直失败就看服务器日志。";
        else msg = "✗ 服务器拒绝了请求：核对服务地址和 API Key 后重试。";
        setStatus(msg);
        PostMessageW(hwnd, WM_TEST_DONE, 0, 0);
    }).detach();
}
// UI 配置收集（定义在窗口区）：含代理三来源的当前值
static Config gatherUiConfig();
struct SingleProxyResult {
    bool ok = false;
    std::string proxy, err, label;
};
#define WM_SINGLE_PROXY_DONE (WM_APP + 12)
// 测试代理：单个=真连 muse.ai:443+出口IP；文本池=全部测活剔除失效；
// 提取链接=提取一个测活（活的留作下一个分配，不浪费额度）
static void onTestProxy(HWND hwnd) {
    if (g_proxyTestRunning || g_guiBatchRunning || g_state != 0) return;
    Config cfg = gatherUiConfig();
    bool usingSystem = false;
    if (cfg.proxyMode == 0 && trimCopy(cfg.proxy).empty()) {
        cfg.proxy = readSystemProxy(); // 留空测电脑系统代理
        usingSystem = !cfg.proxy.empty();
    }
    if (cfg.proxyMode == 0 && trimCopy(cfg.proxy).empty()) {
        SetWindowTextW(g_status,
            u8w("没填代理且电脑没开系统代理：开代理软件的系统代理，或手动填代理再测试。").c_str());
         return;
    }
    if (cfg.proxyMode == 1 && trimCopy(cfg.proxyPool).empty()) {
        SetWindowTextW(g_status,
            u8w("代理池是空的：先粘贴多行代理（一行一个）再测活。").c_str());
         return;
    }
    if (cfg.proxyMode == 2 && trimCopy(cfg.proxyExtract).empty()) {
        SetWindowTextW(g_status,
            u8w("先填提取链接（访问一次返回一个 ip:端口 的 API 地址）再测试。").c_str());
         return;
    }
    if (cfg.proxyMode == 0) {
        ProxySpec sp; std::string err;
        if (!parseProxy(cfg.proxy, sp, err)) {
            SetWindowTextW(g_status, u8w("✗ " + err).c_str());
            logLine("✗ 代理测试：" + err);
             return;
        }
    }
    if (usingSystem) { Config keep = cfg; keep.proxy = ""; saveConfig(keep); }
    else saveConfig(cfg);
    g_proxyTestRunning = true;
    EnableWindow(g_testProxy, FALSE);
    SetWindowTextW(g_testProxy, u8w("测试中…").c_str());
    SetWindowTextW(g_status, u8w("正在测活代理（真连 muse.ai）…").c_str());
    std::thread([hwnd, cfg]() {
        std::string msg;
        if (cfg.proxyMode == 0) {
            ProxySpec sp; std::string e;
            parseProxy(cfg.proxy, sp, e);
            logLine("… 正在测试代理 " + proxyDisplay(sp) + "（真连 muse.ai:443）");
            bool ok = false;
            msg = testProxy(cfg.proxy, ok);
        } else if (cfg.proxyMode == 1) {
            poolInit(1, cfg.proxy, cfg.proxyPool, cfg.proxyExtract);
            msg = poolTestAll();
        } else {
            poolInit(2, cfg.proxy, cfg.proxyPool, cfg.proxyExtract);
            msg = "✗ 提取测试失败：多次没取到可用代理，检查提取链接/额度后重试。";
            for (int attempt = 0; attempt < 3; attempt++) {
                std::string resp, ferr;
                if (!httpGetUrl(cfg.proxyExtract, resp, ferr)) {
                    msg = "✗ " + ferr;
                    break;
                }
                auto cands = parseExtractResponse(resp);
                if (cands.empty()) {
                    blog("… 提取链接没返回代理，再取一次");
                    continue;
                }
                std::string eff; long long ms = 0;
                ProxySpec sp; std::string e;
                parseProxy(cands[0], sp, e);
                if (proxyAlive(cands[0], eff, ms)) {
                    std::string norm = normalizeProxy(cands[0], eff);
                    {
                        std::lock_guard<std::mutex> lk(g_pool.mu);
                        g_pool.items.insert(g_pool.items.begin(), norm);
                        for (size_t i = 1; i < cands.size(); i++)
                            g_pool.items.push_back(cands[i]);
                    }
                    poolStatusPost();
                    msg = "✓ 提取代理可用（" + proxyDisplay(sp) +
                          "，延迟 " + std::to_string(ms) +
                          "ms），已留作下一个账号分配。";
                    break;
                }
                blog("… 提取到的代理 " + proxyDisplay(sp) +
                     " 测活失败（已失效），再取一个");
            }
        }
        setStatus(msg);
        PostMessageW(hwnd, WM_PROXY_DONE, 0, 0);
    }).detach();
}
// 代理已定后打开登录（右侧内嵌 WebView2 优先，无则回退容器注明）
static void openLoginWithProxy(const std::string& label,
                               const std::string& proxy) {
    g_loginProxy = proxy;
    int r = openEmbeddedBrowser(GetModuleHandleW(nullptr), label, proxy);
    if (r < 0) {
        upsertListRow(label, "", "fail", g_openErr);
        SetWindowTextW(g_status, u8w("✗ " + g_openErr).c_str());
        logLine("✗ " + g_openErr);
        resetIdle("");
        return;
    }
    if (r == 1) {
        g_state = 1;
        lockInputs(true);
        EnableWindow(g_btn, TRUE);
        SetWindowTextW(g_btn, u8w("登录完成，同步").c_str());
        SetWindowTextW(g_status, u8w("请在右侧内置浏览器登录 muse.ai，"
            "检测到登录会自动同步，也可点「登录完成，同步」。").c_str());
        logLine("… 已在右侧打开内置浏览器（" + label +
                "），请登录 muse.ai，检测到登录自动同步");
        return;
    }
    std::string err;
    if (!openContainerLogin(label, proxy, err)) {
        upsertListRow(label, "", "fail", err);
        setPlaceholder("内置浏览器打不开",
            "这台电脑没有可用的 WebView2 运行时，\n"
            "回退的隔离容器也没能打开。\n"
            "请安装 Microsoft Edge（自带 WebView2 运行时）后重试。");
        SetWindowTextW(g_status, u8w("✗ " + err).c_str());
        logLine("✗ " + err);
        resetIdle("");
        return;
    }
    g_state = 1;
    lockInputs(true);
    EnableWindow(g_btn, TRUE);
    SetWindowTextW(g_btn, u8w("登录完成，同步").c_str());
    setPlaceholder("已改用系统浏览器隔离窗口",
        "内置浏览器（WebView2）没能打开，原因见左侧日志。\n"
        "已自动改用系统 Edge/Chrome 的隔离窗口登录 muse.ai，\n"
        "登录后回到本窗口点「登录完成，同步」即可，效果一样。");
    setBrowserTitle("内置浏览器不可用 · 已改用系统浏览器隔离窗口");
    SetWindowTextW(g_status, u8w("已回退隔离容器窗口登录 muse.ai，"
        "看到聊天界面后回来点「登录完成，同步」（不要退出登录）。").c_str());
    logLine("… 内置浏览器不可用（" + g_wv2FailReason + "），已改用系统浏览器隔离窗口登录 " + label);
}

static void onButton(HWND hwnd) {
    if (g_guiBatchRunning || g_proxyTestRunning) return;
    if (g_state == 0) {
        std::string server = normalizeServer(getText(g_server));
        std::string key = trimCopy(getText(g_key));
        std::string label = safeLabel(trimCopy(getText(g_label)));
        if (server.empty() || key.empty()) {
            SetWindowTextW(g_status, u8w("服务地址和 API Key 都要填。").c_str());
            SetFocus(server.empty() ? g_server : g_key);
            return;
        }
        Config cfg = gatherUiConfig();
        cfg.server = server; cfg.key = key;
        if (cfg.proxyMode == 0 && !trimCopy(cfg.proxy).empty()) {
            ProxySpec sp; std::string perr;
            if (!parseProxy(cfg.proxy, sp, perr)) {
                SetWindowTextW(g_status, u8w("✗ " + perr).c_str());
                logLine("✗ " + perr);
                
                return;
            }
        }
        if (cfg.proxyMode == 1 && trimCopy(cfg.proxyPool).empty()) {
            SetWindowTextW(g_status, u8w("代理池是空的：粘贴多行代理，或切到「单个代理」。").c_str());
             return;
        }
        if (cfg.proxyMode == 2 && trimCopy(cfg.proxyExtract).empty()) {
            SetWindowTextW(g_status, u8w("先填提取链接，或切到「单个代理」。").c_str());
             return;
        }
        SetWindowTextW(g_server, u8w(server).c_str());
        if (label.empty()) {
            std::mt19937 rng((unsigned)GetTickCount() ^ (unsigned)GetCurrentProcessId());
            label = "muse-" + std::to_string(1000 + rng() % 9000);
        }
        SetWindowTextW(g_label, u8w(label).c_str());
        saveConfig(cfg);
        g_curLabel = label;
        g_loginServer = server; g_loginKey = key; g_loginProxy.clear();
        upsertListRow(label, "", "running", "分配代理中");
        poolInit(cfg.proxyMode, cfg.proxy, cfg.proxyPool, cfg.proxyExtract);
        // 先测活/分配代理（工作线程），再打开登录；绝不静默直连
        g_state = 1;
        g_singleAllocPendingFwd = true;
        g_singleAllocCancel = false;
        lockInputs(true);
        EnableWindow(g_btn, FALSE);
        SetWindowTextW(g_btn, u8w("分配代理中…").c_str());
        SetWindowTextW(g_status, u8w("正在测活并分配代理…").c_str());
        logLine("… " + label + " 正在测活并分配代理");
        std::thread([hwnd, label]() {
            auto* res = new SingleProxyResult();
            res->label = label;
            res->ok = resolveProxyForAccount("", res->proxy, res->err);
            if (!PostMessageW(hwnd, WM_SINGLE_PROXY_DONE, 0, (LPARAM)res))
                delete res;
        }).detach();
    } else if (g_state == 1 && g_useWebView) {
        requestWebViewCookies(true);
    } else if (g_state == 1 && !g_singleAllocPendingFwd) {
        g_state = 2;
        lockInputs(true);
        EnableWindow(g_btn, FALSE);
        SetWindowTextW(g_btn, u8w("同步中…").c_str());
        SetWindowTextW(g_status, u8w("正在从回退容器取登录状态并同步…").c_str());
        logLine("… 正在从回退容器读取 " + g_curLabel + " 的登录状态并同步");
        std::thread(syncWorker, normalizeServer(getText(g_server)),
                    trimCopy(getText(g_key)), g_curLabel, g_port,
                    g_loginProxy).detach();
    }
}


// ------------------------------------------------------------ 批量模式
// GUI 批量与命令行 --batch 共用同一队列逻辑：
// - GUI（双击 exe）：同一进程同一窗口内跑，逐个在右侧内嵌 WebView2
//   登录同步，日志进日志区 + batch.log，账号列表实时更新，绝不 spawn
//   终端。队列在工作线程，WebView 创建/关闭封送主线程。
// - 命令行（Muse 操控）：--batch accounts.txt [--server/--key/--proxy
//   覆盖配置，缺省读 config.json] [--timeout 秒] [--interval 秒]
//   [--retries 次] [--engine auto|webview|container]
//   [--proxy-pool 代理文本文件] [--proxy-extract 提取链接]
//   [--status-file 路径] [--delete-input]；--status 打印状态 JSON。
//   代理来源缺省读 config.json（单个/文本池/提取链接），批量每号自动
//   分配测活通过的代理，失效自动换下一个。
// txt 一行一个账号，# 注释，分隔符 |/Tab/逗号/空格均可：
//   标签|邮箱|密码|代理 / 邮箱|密码|代理 / 邮箱 密码 /
//   标签|hatch_sess=...; 其他=...（cookie 行直同步）
// 失败跳过继续下一个，整轮后失败号重试；进度写 batch-status.json
// （邮箱脱敏、绝不写密码），退出码=最终失败数。
static FILE* g_log = nullptr;
static void blog(const std::string& s) {
    if (g_guiMode && g_mainWnd) {
        auto* p = new std::wstring(u8w(s));
        if (!PostMessageW(g_mainWnd, WM_LOG, 0, (LPARAM)p)) delete p;
    } else {
        printf("%s\n", s.c_str()); fflush(stdout);
    }
    if (g_log) { fprintf(g_log, "%s\n", s.c_str()); fflush(g_log); }
}
static std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n");
    if (a == std::string::npos) return "";
    return s.substr(a, s.find_last_not_of(" \t\r\n") - a + 1);
}
static std::vector<std::string> split(const std::string& s, char sep) {
    std::vector<std::string> out; size_t i = 0;
    while (true) {
        size_t j = s.find(sep, i);
        out.push_back(s.substr(i, j == std::string::npos ? j : j - i));
        if (j == std::string::npos) break;
        i = j + 1;
    }
    return out;
}
static std::string maskEmail(const std::string& e) {
    size_t at = e.find('@');
    if (at == std::string::npos || at == 0) return e.empty() ? "" : "***";
    return e.substr(0, 1) + "***" + e.substr(at);
}
struct BatchItem {
    std::string label, email, password, proxy, cookieLine;
    std::string assignedProxy; // 本轮实际分配/测活通过的代理
    int lineNo = 0;
    std::string status = "pending"; // pending|running|ok|fail
    std::string msg;
    int attempts = 0;
};
static std::string g_statusFile;
static void writeBatchStatus(const std::vector<BatchItem>& items,
                             const std::string& phase) {
    if (g_statusFile.empty()) return;
    int okN = 0, failN = 0, doneN = 0;
    std::string cur;
    for (auto& it : items) {
        if (it.status == "ok") { okN++; doneN++; }
        else if (it.status == "fail") { failN++; doneN++; }
        else if (it.status == "running") cur = it.label;
    }
    std::string out = "{\"phase\":\"" + phase + "\",\"total\":" +
        std::to_string(items.size()) + ",\"done\":" + std::to_string(doneN) +
        ",\"ok\":" + std::to_string(okN) + ",\"fail\":" + std::to_string(failN) +
        ",\"current\":\"" + jsonEscape(cur) + "\",\"items\":[";
    for (size_t i = 0; i < items.size(); i++) {
        if (i) out += ",";
        out += "{\"label\":\"" + jsonEscape(items[i].label) +
               "\",\"email\":\"" + jsonEscape(maskEmail(items[i].email)) +
               "\",\"status\":\"" + items[i].status +
               "\",\"attempts\":" + std::to_string(items[i].attempts) +
               ",\"msg\":\"" + jsonEscape(items[i].msg) + "\"}";
    }
    out += "]}\n";
    std::string tmp = g_statusFile + ".tmp";
    FILE* f = _wfopen(u8w(tmp).c_str(), L"wb");
    if (!f) return;
    fwrite(out.c_str(), 1, out.size(), f); fclose(f);
    MoveFileExW(u8w(tmp).c_str(), u8w(g_statusFile).c_str(),
                MOVEFILE_REPLACE_EXISTING);
}
// 解析一行；返回 false 表示格式不对（不回显原文，防密码进日志）
static bool parseBatchLine(const std::string& line, BatchItem& it) {
    std::vector<std::string> parts;
    if (line.find('|') != std::string::npos) parts = split(line, '|');
    else if (line.find('\t') != std::string::npos) parts = split(line, '\t');
    else if (line.find(',') != std::string::npos) parts = split(line, ',');
    else parts = split(line, ' ');
    std::vector<std::string> f;
    for (auto& x : parts) { x = trim(x); if (!x.empty()) f.push_back(x); }
    if (f.empty()) return false;
    if (f.size() >= 2 && f[1].find("hatch_sess=") != std::string::npos) {
        it.label = safeLabel(f[0]); it.cookieLine = f[1];
        return !it.label.empty();
    }
    auto isEmail = [](const std::string& v) {
        size_t at = v.find('@');
        return at != std::string::npos && at > 0 &&
               v.find('.', at) != std::string::npos;
    };
    size_t base = 0;
    if (isEmail(f[0])) {
        it.email = f[0];
        it.label = safeLabel(f[0].substr(0, f[0].find('@')));
    } else if (f.size() >= 2 && isEmail(f[1])) {
        it.label = safeLabel(f[0]); it.email = f[1]; base = 1;
    } else return false;
    if (f.size() > base + 1) it.password = f[base + 1];
    if (f.size() > base + 2) it.proxy = f[base + 2];
    return !it.label.empty();
}
static void parseBatchContent(std::string content,
                              std::vector<BatchItem>& items, int& badN) {
    if (content.size() >= 3 && (unsigned char)content[0] == 0xEF)
        content.erase(0, 3); // BOM
    items.clear(); badN = 0;
    int lineNo = 0;
    for (auto& rawLine : split(content, '\n')) {
        lineNo++;
        std::string line = trim(rawLine);
        if (line.empty() || line[0] == '#') continue;
        BatchItem it; it.lineNo = lineNo;
        if (!parseBatchLine(line, it)) {
            blog("✗ 第 " + std::to_string(lineNo) +
                 " 行格式不对（应为 标签|邮箱|密码 或 邮箱|密码），已跳过");
            badN++; continue;
        }
        bool dup = false;
        for (auto& x : items)
            if (x.label == it.label) { dup = true; break; }
        if (dup) {
            blog("… " + it.label + " 标签重复，跳过第 " +
                 std::to_string(lineNo) + " 行");
            continue;
        }
        items.push_back(it);
    }
    content.assign(content.size(), 0); // 含密码，尽快清内存
}
// GUI 账号列表逐项更新（工作线程 -> 主线程）
struct BatchItemUpdate {
    int idx; std::string status, msg;
};
static void notifyBatchItem(int idx, const BatchItem& it) {
    if (!g_guiMode || !g_mainWnd) return;
    auto* u = new BatchItemUpdate{idx, it.status, it.msg};
    if (!PostMessageW(g_mainWnd, WM_BATCH_ITEM, 0, (LPARAM)u)) delete u;
    if (it.status == "running")
        setBrowserTitle("内置浏览器 · muse.ai · " + it.label +
                        "（批量登录中）");
}
// CDP 执行 JS（容器自动填表用，尽力而为）
static void cdpEval(int port, const std::string& expr) {
    std::string list = httpGetLocal(port, "/json/list");
    bool found;
    std::string wsUrl = jsonStr(list, "webSocketDebuggerUrl", found);
    if (!found) return;
    size_t p = wsUrl.find("/devtools/");
    WS ws;
    if (!ws.connectTo(port, p == std::string::npos ? "/" : wsUrl.substr(p))) return;
    ws.sendFrame(0x1, "{\"id\":7,\"method\":\"Runtime.evaluate\",\"params\":"
                      "{\"expression\":\"" + jsonEscape(expr) + "\"}}");
    std::string resp;
    for (int i = 0; i < 10 && ws.recvText(resp); i++)
        if (resp.find("\"id\":7") != std::string::npos) break;
    ws.close();
}
// 回退容器逐个登录（外部 Edge/Chrome 窗口，仅无 WebView2 时）
static bool batchOneContainer(const std::string& server, const std::string& key,
                     const std::string& label, const std::string& email,
                     const std::string& password, int timeoutSec,
                     std::string& msg, const std::string& proxy = "") {
    std::string proxyArg, perr;
    if (!browserProxyArg(proxy, proxyArg, perr)) { msg = perr; return false; }
    std::string browser = findBrowser();
    if (browser.empty()) {
        stopLocalProxy();
        msg = "没找到 Edge/Chrome：请安装 Microsoft Edge 后重试";
        return false;
    }
    std::string profile = profileDir(label);
    int port = freePort();
    std::wstring cmd = L"\"" + u8w(browser) + L"\" --user-data-dir=\"" +
        u8w(profile) + L"\" --remote-debugging-port=" + std::to_wstring(port) +
        L" --remote-allow-origins=* --no-first-run --no-default-browser-check ";
    if (!proxyArg.empty()) cmd += L"--proxy-server=" + u8w(proxyArg) + L" ";
    cmd += L"https://muse.ai";
    STARTUPINFOW si{}; si.cb = sizeof(si);
    PROCESS_INFORMATION proc{};
    if (!CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE, 0,
                        nullptr, nullptr, &si, &proc)) {
        stopLocalProxy();
        msg = "回退容器启动失败：请确认 Edge/Chrome 能正常打开，再重试";
        return false;
    }
    bool ok = false;
    auto esc = [](std::string v) {
        std::string o;
        for (char c : v) {
            if (c == '\\' || c == '\'') o += '\\';
            if (c == '\n' || c == '\r') continue;
            o += c;
        }
        return o;
    };
    std::string js =
        "(function(){function set(el,v){if(!el||!v||el.value)return;"
        "var d=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value');"
        "d.set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));"
        "el.dispatchEvent(new Event('change',{bubbles:true}));}"
        "set(document.querySelector('input[type=email],input[name*=email i],input[autocomplete*=email]'),'" +
        esc(email) + "');"
        "set(document.querySelector('input[type=password]'),'" +
        esc(password) + "');})()";
    DWORD deadline = GetTickCount() + (DWORD)timeoutSec * 1000;
    int tries = 0;
    msg = "超时未检测到登录（" + std::to_string(timeoutSec) +
          " 秒内没登录成功，可能卡在验证码/Google 登录，下轮会重试）";
    while ((int)(deadline - GetTickCount()) > 0) {
        for (int i = 0; i < 6 && !g_batchCancel; i++) Sleep(500);
        if (g_batchCancel) { msg = "已取消"; break; }
        if (tries < 6) { cdpEval(port, js); tries++; }
        std::vector<Cookie> cookies; std::string err, note;
        if (extractCookies(port, cookies, err)) {
            ok = syncToServer(server, key, label, cookies, err, note, proxy);
            msg = ok ? note + "（" + std::to_string(cookies.size()) + " 条 cookie）"
                     : err;
            break;
        }
    }
    TerminateProcess(proc.hProcess, 0);
    CloseHandle(proc.hProcess); CloseHandle(proc.hThread);
    stopLocalProxy();
    return ok;
}
// GUI 工作线程 -> 主线程打开/关闭内嵌 WebView（COM STA 必须主线程）
struct WebViewReq {
    std::string label, proxy;
    int result = 0;
    HANDLE done = nullptr;
};
static int guiOpenWebView(const std::string& label, const std::string& proxy) {
    WebViewReq req;
    req.label = label; req.proxy = proxy;
    req.done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!PostMessageW(g_mainWnd, WM_OPEN_WEBVIEW, 0, (LPARAM)&req)) {
        CloseHandle(req.done);
        return 0;
    }
    WaitForSingleObject(req.done, 30000);
    CloseHandle(req.done);
    return req.result;
}
static void guiCloseWebView() {
    HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (PostMessageW(g_mainWnd, WM_CLOSE_WEBVIEW, 0, (LPARAM)done))
        WaitForSingleObject(done, 10000);
    CloseHandle(done);
}
// 内置浏览器逐个登录；返回 1 成功 / 0 失败 / -1 无 WebView2（回退容器）
// / -2 硬错误（代理等，不回退直连）
static int batchOneWebView(const std::string& server, const std::string& key,
                           BatchItem& it, int timeoutSec,
                           const std::string& proxy) {
    g_batchActive = true; g_batchDone = false; g_batchOk = false;
    g_batchCookiesReady = false; g_batchNoWebView = false;
    g_batchCookies.clear();
    g_batchMsg.clear(); g_batchEmail = it.email;
    g_batchPassword = it.password; g_batchFillTries = 0;
    g_curLabel = it.label;
    g_loginServer = server; g_loginKey = key; g_loginProxy = proxy;
    g_state = 1;
    int r = g_guiMode ? guiOpenWebView(it.label, proxy)
                      : openEmbeddedBrowser(GetModuleHandleW(nullptr),
                                            it.label, proxy);
    if (r == 0) {
        g_batchActive = false; g_state = 0;
        g_batchPassword.assign(g_batchPassword.size(), 0);
        g_batchPassword.clear(); g_batchEmail.clear();
        return -1;
    }
    if (r < 0) {
        it.msg = g_openErr;
        g_batchActive = false; g_state = 0;
        g_batchPassword.assign(g_batchPassword.size(), 0);
        g_batchPassword.clear(); g_batchEmail.clear();
        return -2;
    }
    DWORD deadline = GetTickCount() + (DWORD)timeoutSec * 1000;
    while (!g_batchDone && !g_batchCancel &&
           (int)(deadline - GetTickCount()) > 0) {
        if (g_guiMode) {
            Sleep(100); // 主线程消息循环照常跑，窗口不卡
        } else {
            MSG m;
            while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
                TranslateMessage(&m); DispatchMessageW(&m);
            }
            Sleep(50);
        }
    }
    bool cancelled = g_batchCancel.load();
    bool noWv = g_batchNoWebView;
    bool cookiesReady = g_batchCookiesReady;
    std::vector<Cookie> cookies = g_batchCookies;
    if (g_guiMode) guiCloseWebView(); else closeWebView();
    g_batchActive = false; g_state = 0;
    g_batchPassword.assign(g_batchPassword.size(), 0);
    g_batchPassword.clear(); g_batchEmail.clear();
    g_batchCookies.clear();
    if (cancelled) { it.msg = "已取消"; return 0; }
    if (noWv && !cookiesReady) return -1;
    if (!cookiesReady) {
        it.msg = g_batchDone && !g_batchMsg.empty()
            ? g_batchMsg
            : "超时未检测到登录（" + std::to_string(timeoutSec) +
              " 秒内没登录成功，可能卡在验证码/Google 登录，下轮会重试）";
        return 0;
    }
    // 同步在本线程做（GUI 时是工作线程，不卡窗口）
    std::string err, note;
    bool ok = syncToServer(server, key, it.label, cookies, err, note, proxy);
    it.msg = ok ? note + "（" + std::to_string(cookies.size()) + " 条 cookie）"
                : err;
    return ok ? 1 : 0;
}
struct BatchOpts {
    int timeoutSec = 300, intervalSec = 8, retries = 1;
    std::string engine = "auto"; // auto|webview|container
    bool deleteInput = false;
    int poolMode = 0;
    std::string singleProxy, poolText, extractUrl;
};
static bool sleepCancelAware(int sec) {
    for (int i = 0; i < sec * 2; i++) {
        if (g_batchCancel) return false;
        Sleep(500);
    }
    return !g_batchCancel.load();
}
// 队列核心（GUI 工作线程 / 命令行主线程共用；poolInit 已先行调用）
static int runBatchQueue(std::vector<BatchItem>& items,
                         const std::string& server, const std::string& key,
                         const BatchOpts& opts, int badN) {
    blog("批量上号：共 " + std::to_string(items.size()) + " 个账号，间隔 " +
         std::to_string(opts.intervalSec) + " 秒，失败重试 " +
         std::to_string(opts.retries) + " 次" +
         (poolEnabled() ? "，每号自动分配代理（失效自动换）" : ""));
    writeBatchStatus(items, "running");
    bool firstAttempt = true;
    for (int round = 0; round <= opts.retries && !g_batchCancel; round++) {
        bool anyPending = false;
        for (size_t i = 0; i < items.size() && !g_batchCancel; i++) {
            BatchItem& it = items[i];
            if (it.status == "ok") continue;
            if (round > 0 && it.status != "fail") continue;
            anyPending = true;
            if (!firstAttempt && opts.intervalSec > 0) {
                blog("… 间隔 " + std::to_string(opts.intervalSec) +
                     " 秒防风控，接着下一个");
                if (!sleepCancelAware(opts.intervalSec)) break;
            }
            firstAttempt = false;
            it.status = "running"; it.attempts++;
            it.msg = "处理中";
            writeBatchStatus(items, "running");
            notifyBatchItem((int)i, it);
            // 定代理：自带测活 / 池分配 / 提取 / 全局 / 直连
            std::string assigned, perr;
            bool ok = false;
            if (!resolveProxyForAccount(it.proxy, assigned, perr)) {
                it.msg = perr;
            } else {
                it.assignedProxy = assigned;
                if (!it.cookieLine.empty()) {
                    std::vector<Cookie> cookies;
                    for (auto& kv : split(it.cookieLine, ';')) {
                        kv = trim(kv);
                        size_t eq = kv.find('=');
                        if (eq != std::string::npos)
                            cookies.push_back({trim(kv.substr(0, eq)),
                                               trim(kv.substr(eq + 1)), -1});
                    }
                    std::string err, note;
                    ok = syncToServer(server, key, it.label, cookies, err,
                                      note, assigned);
                    it.msg = ok ? note + "（cookie 行直同步）" : err;
                } else {
                    std::string proxyNote;
                    if (!assigned.empty()) {
                        ProxySpec sp; std::string e;
                        if (parseProxy(assigned, sp, e))
                            proxyNote = "，代理 " + proxyDisplay(sp);
                    }
                    blog("… [" + std::to_string(i + 1) + "/" +
                         std::to_string(items.size()) + "] " + it.label + " " +
                         maskEmail(it.email) +
                         " 打开内置浏览器登录（验证码/Google 需在窗口人工完成）" +
                         proxyNote);
                    int r = -1;
                    if (opts.engine != "container")
                        r = batchOneWebView(server, key, it, opts.timeoutSec,
                                            assigned);
                    if (r < 0 && r != -2) {
                        if (opts.engine == "webview") {
                            it.msg = "内置浏览器打不开（系统可能缺 WebView2 运行时），装好 Edge/WebView2 后重试";
                        } else {
                            blog("… " + it.label +
                                 " 无内置浏览器，回退隔离容器（外部 Edge/Chrome 窗口）");
                            if (g_guiMode)
                                setBrowserTitle("已回退隔离容器 · " + it.label);
                            ok = batchOneContainer(server, key, it.label,
                                                   it.email, it.password,
                                                   opts.timeoutSec, it.msg,
                                                   assigned);
                        }
                    } else ok = r == 1;
                }
            }
            it.status = ok ? "ok" : "fail";
            blog(std::string(ok ? "✓ " : "✗ ") + it.label + " " + it.msg);
            writeBatchStatus(items, "running");
            notifyBatchItem((int)i, it);
        }
        if (!anyPending) break;
        bool allOk = true;
        for (auto& it : items) if (it.status != "ok") allOk = false;
        if (allOk) break;
        if (round < opts.retries && !g_batchCancel)
            blog("… 本轮有失败，间隔后重试失败号（代理会重新分配）");
    }
    if (g_batchCancel) {
        for (size_t i = 0; i < items.size(); i++) {
            if (items[i].status == "pending" ||
                items[i].status == "running") {
                items[i].status = "fail";
                items[i].msg = "已取消";
                notifyBatchItem((int)i, items[i]);
            }
        }
        blog("… 批量队列已取消");
    }
    int okN = 0, failN = badN;
    for (auto& it : items) {
        it.password.assign(it.password.size(), 0); it.password.clear();
        it.cookieLine.assign(it.cookieLine.size(), 0); it.cookieLine.clear();
        if (it.status == "ok") okN++; else failN++;
    }
    writeBatchStatus(items, "done");
    blog("完成：成功 " + std::to_string(okN) + "，失败 " +
         std::to_string(failN) + "。状态文件：" + g_statusFile);
    return failN > 125 ? 125 : failN;
}
// 命令行批量入口（Muse 操控；终端输出可接受）
static int runBatch(const std::string& txtPath, const std::string& server,
                    const std::string& key, const BatchOpts& opts) {
    if (AttachConsole(ATTACH_PARENT_PROCESS) || AllocConsole()) {
        FILE* f;
        freopen_s(&f, "CONOUT$", "w", stdout);
        SetConsoleOutputCP(CP_UTF8);
    }
    ensureDir(appDataDir());
    g_log = _wfopen(u8w(appDataDir() + "\\batch.log").c_str(), L"a");
    if (g_statusFile.empty())
        g_statusFile = appDataDir() + "\\batch-status.json";
    std::string content;
    if (txtPath == "-") {
        char buf[8192]; size_t n;
        while ((n = fread(buf, 1, sizeof(buf), stdin)) > 0)
            content.append(buf, n);
    } else {
        FILE* in = _wfopen(u8w(txtPath).c_str(), L"rb");
        if (!in) { blog("✗ 打不开账号文件：" + txtPath + "，检查路径后重试"); return 1; }
        char buf[8192]; size_t n;
        while ((n = fread(buf, 1, sizeof(buf), in)) > 0)
            content.append(buf, n);
        fclose(in);
        if (opts.deleteInput) DeleteFileW(u8w(txtPath).c_str());
    }
    std::vector<BatchItem> items; int badN = 0;
    parseBatchContent(content, items, badN);
    content.assign(content.size(), 0); content.clear();
    poolInit(opts.poolMode, opts.singleProxy, opts.poolText, opts.extractUrl);
    int rc = runBatchQueue(items, server, key, opts, badN);
    if (g_log) { fclose(g_log); g_log = nullptr; }
    return rc;
}
// GUI 批量工作线程（同进程同窗口，日志进日志区 + batch.log）
static void guiBatchWorker(std::vector<BatchItem> items, int badN,
                           std::string server, std::string key,
                           BatchOpts opts) {
    ensureDir(appDataDir());
    if (!g_log) g_log = _wfopen(u8w(appDataDir() + "\\batch.log").c_str(), L"a");
    if (g_statusFile.empty())
        g_statusFile = appDataDir() + "\\batch-status.json";
    int failN = runBatchQueue(items, server, key, opts, badN);
    if (g_log) { fclose(g_log); g_log = nullptr; }
    PostMessageW(g_mainWnd, WM_BATCH_DONE, (WPARAM)failN, 0);
}
static int printBatchStatus() {
    if (AttachConsole(ATTACH_PARENT_PROCESS) || AllocConsole()) {
        FILE* f;
        freopen_s(&f, "CONOUT$", "w", stdout);
        SetConsoleOutputCP(CP_UTF8);
    }
    std::string path = g_statusFile.empty()
        ? appDataDir() + "\\batch-status.json" : g_statusFile;
    FILE* in = _wfopen(u8w(path).c_str(), L"rb");
    if (!in) { printf("{\"phase\":\"none\"}\n"); return 1; }
    char buf[8192]; size_t n;
    while ((n = fread(buf, 1, sizeof(buf), in)) > 0)
        fwrite(buf, 1, n, stdout);
    fclose(in);
    return 0;
}


// ------------------------------------------------------------ 窗口
// 单窗口暗色主题：深灰底 + 橙色强调（与工作台一致），控件自绘统一。
// 左侧面板：配置/操作/账号列表/日志；右侧内嵌 WebView2 登录区。
#define WM_POOL_STATUS (WM_APP + 13)
static int S(int v) { return MulDiv(v, g_dpi, 96); }
static HFONT makeFont(int px, int weight) {
    return CreateFontW(-S(px), 0, 0, 0, weight, 0, 0, 0, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
        DEFAULT_PITCH, L"Microsoft YaHei UI");
}
static HFONT g_font = nullptr, g_smallFont = nullptr, g_titleFont = nullptr,
             g_monoFont = nullptr;
static std::vector<std::pair<HWND, int>> g_fontControls; // 0正文 1小 2标题 3等宽
static void applyFonts() {
    if (g_font) DeleteObject(g_font);
    if (g_smallFont) DeleteObject(g_smallFont);
    if (g_titleFont) DeleteObject(g_titleFont);
    if (g_monoFont) DeleteObject(g_monoFont);
    g_font = makeFont(15, FW_NORMAL);
    g_smallFont = makeFont(13, FW_NORMAL);
    g_titleFont = makeFont(23, FW_SEMIBOLD);
    g_monoFont = CreateFontW(-S(13), 0, 0, 0, FW_NORMAL, 0, 0, 0,
        DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY, FIXED_PITCH, L"Consolas");
    for (auto& [h, kind] : g_fontControls) {
        HFONT f = kind == 2 ? g_titleFont : kind == 1 ? g_smallFont
                : kind == 3 ? g_monoFont : g_font;
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
    }
}
static std::mutex g_logMu; static std::vector<std::string> g_logBuf;
static void logLine(const std::string& s) {
    { std::lock_guard<std::mutex> lk(g_logMu); g_logBuf.push_back(s);
      if (g_logBuf.size() > 300) g_logBuf.erase(g_logBuf.begin()); }
    if (g_guiMode && g_mainWnd) {
        auto* p = new std::wstring(u8w(s));
        if (!PostMessageW(g_mainWnd, WM_LOG, 0, (LPARAM)p)) delete p;
    } else {
        printf("%s\n", s.c_str()); fflush(stdout);
    }
}
static void setBrowserTitle(const std::string& s) {
    if (!g_guiMode || !g_mainWnd) return;
    auto* p = new std::wstring(u8w(s));
    if (!PostMessageW(g_mainWnd, WM_BROWSER_TITLE, 0, (LPARAM)p)) delete p;
}
static void poolStatusPost() {
    if (g_guiMode && g_mainWnd) PostMessageW(g_mainWnd, WM_POOL_STATUS, 0, 0);
}
// 代理三来源的界面状态（与 config.json 同步）
static int g_proxyMode = 0;
static std::string g_cfgProxy, g_cfgProxyPool, g_cfgProxyExtract;
static HWND g_title, g_subtitle, g_lblServer, g_lblKey, g_lblLabel;
static HWND g_proxyLabel, g_lblList, g_lblLog, g_poolStatus;
static std::vector<RECT> g_frameRects; // 输入框/列表/日志的描边框
static void layoutMain();
static Config gatherUiConfig() {
    Config c;
    c.server = normalizeServer(getText(g_server));
    c.key = trimCopy(getText(g_key));
    // 只走电脑系统代理：无代理输入区，手动/池/提取全部不用
    c.proxy.clear(); c.proxyPool.clear(); c.proxyExtract.clear();
    c.proxyMode = 0;
    g_cfgProxy.clear(); g_cfgProxyPool.clear(); g_cfgProxyExtract.clear();
    g_proxyMode = 0;
    return c;
}
static const char* proxyModeLabel(int mode) {
    return mode == 1 ? "代理池（一行一个，自动去重、测活、逐号分配）"
         : mode == 2 ? "提取链接（访问一次取一个 ip:端口，失效自动再取）"
                     : "代理地址（留空走电脑系统代理；手动填优先）";
}
static const char* proxyTestLabel(int mode) {
    return mode == 1 ? "池测活" : mode == 2 ? "提取测试" : "测试代理";
}
static void refreshPoolStatus() {
    if (!g_poolStatus) return;
    std::string s;
    if (true) {
        std::string sys = readSystemProxy();
        s = sys.empty() ? "电脑没开系统代理（直连）" : "走电脑系统代理 " + sys;
    } else {
        std::lock_guard<std::mutex> lk(g_pool.mu);
        s = "池中待分配 " + std::to_string(g_pool.items.size()) +
            " · 已分配 " + std::to_string(g_pool.used.size()) +
            " · 已失效 " + std::to_string(g_pool.deadCount);
    }
    SetWindowTextW(g_poolStatus, u8w(s).c_str());
}
static void applyProxyMode(int, bool) { refreshPoolStatus(); layoutMain(); }
// ------------------------------------------------------------ 账号列表
static std::wstring listRowText(const ListRow& r) {
    std::string s = r.label;
    if (!r.email.empty()) s += "  " + maskEmail(r.email);
    std::string st = r.status == "running" ? "登录中"
                   : r.status == "ok" ? "成功"
                   : r.status == "fail" ? "失败" : "待处理";
    s += "  · " + st;
    if (!r.msg.empty() && r.status != "pending") s += "：" + r.msg;
    return u8w(s);
}
static void refreshList() {
    if (!g_list) return;
    int top = (int)SendMessageW(g_list, LB_GETTOPINDEX, 0, 0);
    SendMessageW(g_list, WM_SETREDRAW, FALSE, 0);
    SendMessageW(g_list, LB_RESETCONTENT, 0, 0);
    for (size_t i = 0; i < g_listRows.size(); i++) {
        std::wstring t = listRowText(g_listRows[i]);
        SendMessageW(g_list, LB_ADDSTRING, 0, (LPARAM)t.c_str());
    }
    if (top > 0) SendMessageW(g_list, LB_SETTOPINDEX, top, 0);
    SendMessageW(g_list, WM_SETREDRAW, TRUE, 0);
    InvalidateRect(g_list, nullptr, TRUE);
}
static int upsertListRow(const std::string& label, const std::string& email,
                         const std::string& status, const std::string& msg) {
    for (size_t i = 0; i < g_listRows.size(); i++) {
        if (g_listRows[i].label == label) {
            if (!email.empty()) g_listRows[i].email = email;
            g_listRows[i].status = status;
            g_listRows[i].msg = msg;
            refreshList();
            return (int)i;
        }
    }
    g_listRows.push_back({label, email, status, msg});
    refreshList();
    return (int)g_listRows.size() - 1;
}
// ------------------------------------------------------------ 布局
static void moveCtl(HWND h, int x, int y, int w, int hh) {
    if (h) MoveWindow(h, x, y, w, hh, TRUE);
}
static void layoutMain() {
    if (!g_mainWnd || !g_server) return;
    RECT rc; GetClientRect(g_mainWnd, &rc);
    int W = rc.right, H = rc.bottom;
    int margin = S(12);
    int leftW = S(408);
    int x = margin + S(16);
    int cw = leftW - S(32);
    int y = S(16);
    g_frameRects.clear();
    auto frame = [&](int fx, int fy, int fw, int fh) {
        g_frameRects.push_back({fx - 1, fy - 1, fx + fw + 1, fy + fh + 1});
    };
    moveCtl(g_title, x, y, cw, S(32)); y += S(33);
    moveCtl(g_subtitle, x, y, cw, S(20)); y += S(25);
    moveCtl(g_lblServer, x, y, cw, S(20)); y += S(22);
    moveCtl(g_server, x, y, cw, S(36)); frame(x, y, cw, S(36)); y += S(44);
    moveCtl(g_lblKey, x, y, cw, S(20)); y += S(22);
    moveCtl(g_key, x, y, cw - S(76), S(36)); frame(x, y, cw - S(76), S(36));
    moveCtl(g_show, x + cw - S(68), y, S(68), S(36)); y += S(44);
    moveCtl(g_lblLabel, x, y, cw, S(20)); y += S(22);
    moveCtl(g_label, x, y, cw, S(36)); frame(x, y, cw, S(36)); y += S(44);
    moveCtl(g_testProxy, x, y, S(104), S(32));
    moveCtl(g_poolStatus, x + S(112), y + S(5), cw - S(112), S(22));
    y += S(40);
    moveCtl(g_btn, x, y, cw, S(46)); y += S(54);
    int bw = (cw - S(16)) / 3;
    moveCtl(g_test, x, y, bw, S(36));
    moveCtl(g_open, x + bw + S(8), y, bw, S(36));
    moveCtl(g_cancel, x + (bw + S(8)) * 2, y, bw, S(36));
    y += S(44);
    moveCtl(g_status, x, y, cw, S(36)); y += S(42);
    // 剩余高度分给账号列表与日志区
    int remain = H - margin - y - S(44); // 两个小标题
    if (remain < S(120)) remain = S(120);
    int listH = remain * 42 / 100;
    int logH = remain - listH;
    moveCtl(g_lblList, x, y, cw, S(20)); y += S(22);
    moveCtl(g_list, x, y, cw, listH); frame(x, y, cw, listH); y += listH + S(8);
    moveCtl(g_lblLog, x, y, cw, S(20)); y += S(22);
    moveCtl(g_logEdit, x, y, cw, logH); frame(x, y, cw, logH);
    // 右侧：标题 + 内嵌浏览器区域（Bounds 跟随 WM_SIZE）
    int rx = margin + leftW + S(12);
    int rw = W - rx - margin;
    if (rw < S(200)) rw = S(200);
    moveCtl(g_browserTitle, rx + S(4), S(16), rw, S(24));
    if (g_browserHost)
        MoveWindow(g_browserHost, rx, S(46), rw, H - S(46) - margin, TRUE);
    InvalidateRect(g_mainWnd, nullptr, TRUE);
}
// ------------------------------------------------------------ GUI 批量入口
static void startGuiBatch(const std::string& content,
                          const std::string& sourceDesc) {
    if (g_guiBatchRunning || g_state != 0 || g_proxyTestRunning) {
        SetWindowTextW(g_status, u8w("正在处理中，先完成或取消当前任务再批量。").c_str());
        return;
    }
    std::string server = normalizeServer(getText(g_server));
    std::string key = trimCopy(getText(g_key));
    if (server.empty() || key.empty()) {
        SetWindowTextW(g_status, u8w("批量上号要先填服务地址和 API Key。").c_str());
        SetFocus(server.empty() ? g_server : g_key);
        return;
    }
    Config cfg = gatherUiConfig();
    cfg.server = server; cfg.key = key;
    if (cfg.proxyMode == 1 && trimCopy(cfg.proxyPool).empty()) {
        SetWindowTextW(g_status, u8w("代理池是空的：粘贴多行代理，或切到「单个代理」。").c_str());
        return;
    }
    if (cfg.proxyMode == 2 && trimCopy(cfg.proxyExtract).empty()) {
        SetWindowTextW(g_status, u8w("先填提取链接，或切到「单个代理」。").c_str());
        return;
    }
    SetWindowTextW(g_server, u8w(server).c_str());
    saveConfig(cfg);
    ensureDir(appDataDir());
    if (!g_log) g_log = _wfopen(u8w(appDataDir() + "\\batch.log").c_str(), L"a");
    std::vector<BatchItem> items; int badN = 0;
    parseBatchContent(content, items, badN);
    if (items.empty()) {
        if (g_log) { fclose(g_log); g_log = nullptr; }
        SetWindowTextW(g_status,
            u8w("没解析到账号：一行一个，格式 标签|邮箱|密码 或 邮箱|密码。").c_str());
        logLine("✗ 批量文本没解析到账号，检查格式（一行一个：标签|邮箱|密码）");
        return;
    }
    g_listRows.clear();
    for (auto& it : items)
        g_listRows.push_back({it.label, it.email, "pending", ""});
    refreshList();
    if (cfg.proxyMode == 2 && g_pool.mode == 2 &&
        g_pool.extractUrl == trimCopy(cfg.proxyExtract) &&
        !g_pool.items.empty()) {
        blog("… 使用提取测试时留下的代理继续分配");
    } else {
        poolInit(cfg.proxyMode, cfg.proxy, cfg.proxyPool, cfg.proxyExtract);
    }
    BatchOpts opts;
    opts.poolMode = cfg.proxyMode;
    opts.singleProxy = cfg.proxy;
    opts.poolText = cfg.proxyPool;
    opts.extractUrl = cfg.proxyExtract;
    g_guiBatchRunning = true;
    g_batchCancel = false;
    lockInputs(true);
    EnableWindow(g_btn, FALSE);
    SetWindowTextW(g_btn, u8w("批量上号中…").c_str());
    EnableWindow(g_cancel, TRUE);
    SetWindowTextW(g_status, u8w("批量队列运行中：逐个在右侧登录同步，进度看账号列表和日志。").c_str());
    setPlaceholder("批量上号中",
        "正在逐个登录同步，账号列表和日志区实时更新进度。\n"
        "需要验证码/Google 登录时，在右侧窗口人工完成即可。");
    logLine("… 批量上号启动（" + sourceDesc + "），共 " +
            std::to_string(items.size()) + " 个账号");
    std::thread(guiBatchWorker, items, badN, server, key, opts).detach();
}
static void onBatchFile() {
    wchar_t path[MAX_PATH] = {};
    OPENFILENAMEW ofn{}; ofn.lStructSize = sizeof(ofn);
    ofn.hwndOwner = g_mainWnd;
    ofn.lpstrFilter = L"账号文本 (*.txt)\0*.txt\0所有文件\0*.*\0";
    ofn.lpstrFile = path; ofn.nMaxFile = MAX_PATH;
    ofn.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST;
    ofn.lpstrTitle = L"选择账号文本（一行一个：标签|邮箱|密码）";
    if (!GetOpenFileNameW(&ofn)) return;
    FILE* f = _wfopen(path, L"rb");
    if (!f) {
        SetWindowTextW(g_status, u8w("✗ 打不开这个文件，换一个账号文本再试。").c_str());
        return;
    }
    std::string content; char buf[8192]; size_t n;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) content.append(buf, n);
    fclose(f);
    startGuiBatch(content, "文件");
    content.assign(content.size(), 0);
}
static void onBatchPaste() {
    if (!OpenClipboard(g_mainWnd)) return;
    HANDLE h = GetClipboardData(CF_UNICODETEXT);
    std::string text;
    if (h) {
        const wchar_t* w = (const wchar_t*)GlobalLock(h);
        if (w) { text = wu8(w); GlobalUnlock(h); }
    }
    CloseClipboard();
    if (trimCopy(text).empty()) {
        SetWindowTextW(g_status, u8w("剪贴板是空的：先复制账号文本（一行一个）再点粘贴批量。").c_str());
        return;
    }
    startGuiBatch(text, "剪贴板粘贴");
    text.assign(text.size(), 0);
}
// ------------------------------------------------------------ 自动更新检查
static bool versionNewer(const std::string& remote, const std::string& local) {
    auto parse = [](std::string v) {
        std::vector<int> out;
        if (!v.empty() && (v[0] == 'v' || v[0] == 'V')) v = v.substr(1);
        size_t i = 0;
        while (i <= v.size()) {
            size_t j = v.find('.', i);
            out.push_back(atoi(v.substr(i, j == std::string::npos
                                               ? j : j - i).c_str()));
            if (j == std::string::npos) break;
            i = j + 1;
        }
        return out;
    };
    auto a = parse(remote), b = parse(local);
    for (size_t i = 0; i < std::max(a.size(), b.size()); i++) {
        int x = i < a.size() ? a[i] : 0, y = i < b.size() ? b[i] : 0;
        if (x != y) return x > y;
    }
    return false;
}
static void checkForUpdate() {
    // 后台查 GitHub Release，有新版提示下载，不强制；失败静默
    std::thread([]() {
        std::string resp, err;
        if (!httpGetUrl("https://api.github.com/repos/textxin886/"
                        "muse2api-integrator/releases/latest", resp, err))
            return;
        bool f1, f2;
        std::string tag = jsonStr(resp, "tag_name", f1);
        std::string url = jsonStr(resp, "html_url", f2);
        if (!f1 || tag.empty() || !versionNewer(tag, kAppVersion)) return;
        if (!f2 || url.empty())
            url = "https://github.com/textxin886/muse2api-integrator/releases";
        auto* p = new std::wstring(u8w(tag + "|" + url));
        if (!PostMessageW(g_mainWnd, WM_UPDATE_AVAIL, 0, (LPARAM)p)) delete p;
    }).detach();
}
// ------------------------------------------------------------ 自绘控件
static void drawButton(DRAWITEMSTRUCT* d) {
    HDC dc = d->hDC; RECT r = d->rcItem;
    bool primary = d->CtlID == 100;
    bool modeBtn = d->CtlID >= 107 && d->CtlID <= 109;
    bool modeSel = modeBtn && (int)d->CtlID - 107 == g_proxyMode;
    bool disabled = (d->itemState & ODS_DISABLED) != 0;
    bool pressed = (d->itemState & ODS_SELECTED) != 0;
    COLORREF fill, border, text;
    if (primary) {
        fill = disabled ? RGB(0x8A, 0x4A, 0x22)
             : pressed ? RGB(0xD9, 0x5A, 0x12) : RGB(0xF0, 0x6A, 0x1A);
        border = fill; text = RGB(255, 255, 255);
    } else if (modeSel) {
        fill = RGB(0x3A, 0x2A, 0x1E);
        border = RGB(0xF0, 0x6A, 0x1A);
        text = RGB(0xFF, 0xB2, 0x7A);
    } else {
        fill = pressed ? RGB(0x3A, 0x3B, 0x40) : RGB(0x2E, 0x2F, 0x33);
        border = RGB(0x3F, 0x40, 0x46);
        text = disabled ? RGB(0x5F, 0x64, 0x6C)
             : d->CtlID == 103 ? RGB(0xFF, 0x7A, 0x6B)
                               : RGB(0xE8, 0xE9, 0xEB);
    }
    HBRUSH br = CreateSolidBrush(fill);
    HPEN pen = CreatePen(PS_SOLID, 1, border);
    HGDIOBJ ob = SelectObject(dc, br), op = SelectObject(dc, pen);
    RoundRect(dc, r.left, r.top, r.right, r.bottom, S(12), S(12));
    SelectObject(dc, ob); SelectObject(dc, op);
    DeleteObject(br); DeleteObject(pen);
    wchar_t t[64]; GetWindowTextW(d->hwndItem, t, 64);
    SetBkMode(dc, TRANSPARENT); SetTextColor(dc, text);
    HFONT f = makeFont(primary ? 16 : 14,
                       primary || modeSel ? FW_SEMIBOLD : FW_NORMAL);
    HGDIOBJ of = SelectObject(dc, f);
    DrawTextW(dc, t, -1, &r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    SelectObject(dc, of); DeleteObject(f);
    if (d->itemState & ODS_FOCUS) {
        RECT fr = r; InflateRect(&fr, -S(4), -S(4));
        DrawFocusRect(dc, &fr);
    }
}
static void drawListRow(DRAWITEMSTRUCT* d) {
    HDC dc = d->hDC; RECT r = d->rcItem;
    int idx = (int)d->itemID;
    COLORREF bg = idx % 2 ? RGB(0x26, 0x27, 0x2B) : RGB(0x23, 0x24, 0x28);
    HBRUSH br = CreateSolidBrush(bg);
    FillRect(dc, &r, br); DeleteObject(br);
    if (idx < 0 || idx >= (int)g_listRows.size()) return;
    const ListRow& row = g_listRows[idx];
    COLORREF dot = row.status == "ok" ? RGB(0x2E, 0xCC, 0x71)
                 : row.status == "fail" ? RGB(0xFF, 0x5A, 0x4D)
                 : row.status == "running" ? RGB(0xF0, 0x6A, 0x1A)
                                           : RGB(0x6B, 0x70, 0x78);
    int cy = (r.top + r.bottom) / 2, rad = S(5);
    HBRUSH db = CreateSolidBrush(dot);
    HGDIOBJ ob = SelectObject(dc, db);
    HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, r.left + S(10), cy - rad, r.left + S(10) + 2 * rad, cy + rad);
    SelectObject(dc, ob); SelectObject(dc, op); DeleteObject(db);
    std::wstring text = listRowText(row);
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, RGB(0xE8, 0xE9, 0xEB));
    HFONT f = makeFont(13, FW_NORMAL);
    HGDIOBJ of = SelectObject(dc, f);
    RECT tr = {r.left + S(28), r.top, r.right - S(8), r.bottom};
    DrawTextW(dc, text.c_str(), -1, &tr,
              DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    SelectObject(dc, of); DeleteObject(f);
}
static void appendLog(const std::wstring& line) {
    if (!g_logEdit) return;
    int len = GetWindowTextLengthW(g_logEdit);
    if (len > 60000) { // 防日志无限涨：砍掉前一半
        SendMessageW(g_logEdit, EM_SETSEL, 0, len / 2);
        SendMessageW(g_logEdit, EM_REPLACESEL, FALSE, (LPARAM)L"");
        len = GetWindowTextLengthW(g_logEdit);
    }
    SendMessageW(g_logEdit, EM_SETSEL, len, len);
    std::wstring s = line + L"\r\n";
    SendMessageW(g_logEdit, EM_REPLACESEL, FALSE, (LPARAM)s.c_str());
    SendMessageW(g_logEdit, EM_SCROLLCARET, 0, 0);
}
static COLORREF statusColorFor(const std::string& u) {
    if (u.rfind("✓", 0) == 0) return RGB(0x2E, 0xCC, 0x71);
    if (u.rfind("✗", 0) == 0) return RGB(0xFF, 0x5A, 0x4D);
    if (u.rfind("…", 0) == 0) return RGB(0xFF, 0xB2, 0x7A);
    return RGB(0x9A, 0xA0, 0xA6);
}

// ------------------------------------------------------------ 本地 MCP 服务
// 127.0.0.1:18765/mcp，JSON-RPC（initialize/tools/list/tools/call）。
// 工具只操控登录器界面，不接收不回显账号密码/API Key。
struct McpAction { std::string action, server, label, result; };
static std::string jsonEsc(const std::string& s) {
    std::string o;
    for (char c : s) {
        if (c == '"') o += "\\\"";
        else if (c == '\\') o += "\\\\";
        else if (c == '\n') o += "\\n";
        else if ((unsigned char)c < 0x20) {}
        else o += c;
    }
    return o;
}
static std::string jsonGetStr(const std::string& j, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t i = j.find(pat); if (i == std::string::npos) return "";
    i = j.find(':', i + pat.size()); if (i == std::string::npos) return "";
    i = j.find('"', i); if (i == std::string::npos) return "";
    std::string o;
    for (size_t k = i + 1; k < j.size(); k++) {
        if (j[k] == '\\' && k + 1 < j.size()) { o += j[++k]; continue; }
        if (j[k] == '"') break;
        o += j[k];
    }
    return o;
}
static std::string mcpCallTool(const std::string& name, const std::string& body) {
    if (name == "get_log") {
        std::lock_guard<std::mutex> lk(g_logMu);
        std::string o;
        for (auto& l : g_logBuf) { o += l; o += "\n"; }
        return o.empty() ? "（暂无日志）" : o;
    }
    McpAction a;
    a.server = jsonGetStr(body, "server");
    a.label = jsonGetStr(body, "label");
    if (name == "open_login") a.action = "open";
    else if (name == "fill_config") a.action = "fill";
    else if (name == "sync") a.action = "sync";
    else if (name == "get_status") a.action = "status";
    else if (name == "list_accounts") a.action = "accounts";
    else return "未知工具：" + name;
    if (!g_mainWnd) return "登录器窗口未就绪";
    SendMessageW(g_mainWnd, WM_MCP_ACTION, 0, (LPARAM)&a);
    return a.result;
}
static const char* kMcpTools = R"JSON({"tools":[
{"name":"open_login","description":"填服务地址/标签并打开 muse.ai 登录页（可选参数 server、label）","inputSchema":{"type":"object","properties":{"server":{"type":"string"},"label":{"type":"string"}}}},
{"name":"fill_config","description":"只填服务地址与账号标签，不打开登录页","inputSchema":{"type":"object","properties":{"server":{"type":"string"},"label":{"type":"string"}}}},
{"name":"get_status","description":"查登录器状态（state/label/server/status）","inputSchema":{"type":"object","properties":{}}},
{"name":"get_log","description":"查登录器日志","inputSchema":{"type":"object","properties":{}}},
{"name":"sync","description":"点「登录完成，同步」","inputSchema":{"type":"object","properties":{}}},
{"name":"list_accounts","description":"账号列表与各自状态","inputSchema":{"type":"object","properties":{}}}
]})JSON";
static void mcpServerThread() {
    SOCKET ls = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (ls == INVALID_SOCKET) return;
    sockaddr_in ad{}; ad.sin_family = AF_INET;
    ad.sin_addr.s_addr = htonl(INADDR_LOOPBACK); ad.sin_port = htons(18765);
    if (bind(ls, (sockaddr*)&ad, sizeof(ad)) || listen(ls, 4)) { closesocket(ls); return; }
    logLine("本地 MCP 已启动：http://127.0.0.1:18765/mcp（只操控界面，不收账号密码）");
    for (;;) {
        SOCKET c = accept(ls, nullptr, nullptr);
        if (c == INVALID_SOCKET) break;
        std::thread([c]() {
            std::string req; char buf[8192]; int n;
            size_t bodyAt = std::string::npos; int contentLen = 0;
            while ((n = recv(c, buf, sizeof(buf), 0)) > 0) {
                req.append(buf, n);
                if (bodyAt == std::string::npos) {
                    bodyAt = req.find("\r\n\r\n");
                    if (bodyAt != std::string::npos) {
                        bodyAt += 4;
                        size_t cl = req.find("Content-Length:");
                        if (cl != std::string::npos) contentLen = atoi(req.c_str() + cl + 15);
                    }
                }
                if (bodyAt != std::string::npos &&
                    (int)(req.size() - bodyAt) >= contentLen) break;
            }
            std::string body = bodyAt == std::string::npos ? "" : req.substr(bodyAt);
            std::string method = jsonGetStr(body, "method");
            std::string id = "null";
            { size_t i = body.find("\"id\"");
              if (i != std::string::npos) {
                  i = body.find(':', i);
                  if (i != std::string::npos) {
                      size_t j = i + 1;
                      while (j < body.size() && (body[j] == ' ')) j++;
                      size_t k = j;
                      while (k < body.size() && (isdigit((unsigned char)body[k]) || body[k] == '"')) k++;
                      if (k > j) id = body.substr(j, k - j);
                  }
              } }
            std::string result;
            if (method == "initialize")
                result = "{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}},"
                         "\"serverInfo\":{\"name\":\"muse-account-login\",\"version\":\"" +
                         std::string(kAppVersion) + "\"}}";
            else if (method == "tools/list") result = kMcpTools;
            else if (method == "tools/call") {
                std::string text = mcpCallTool(jsonGetStr(body, "name"), body);
                result = "{\"content\":[{\"type\":\"text\",\"text\":\"" + jsonEsc(text) + "\"}]}";
            } else if (method.rfind("notifications/", 0) == 0) result = "";
            else result = "{\"error\":{\"code\":-32601,\"message\":\"method not found\"}}";
            std::string respBody = result.empty() ? "" :
                "{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"result\":" + result + "}";
            std::string resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                "Content-Length: " + std::to_string(respBody.size()) +
                "\r\nConnection: close\r\n\r\n" + respBody;
            send(c, resp.c_str(), (int)resp.size(), 0);
            closesocket(c);
        }).detach();
    }
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_ERASEBKGND: {
            HDC dc = (HDC)wp; RECT rc; GetClientRect(hwnd, &rc);
            HBRUSH bg = CreateSolidBrush(RGB(0x1A, 0x1B, 0x1E));
            FillRect(dc, &rc, bg); DeleteObject(bg);
            // 左侧面板
            RECT panel = {S(12), S(12), S(12) + S(408), rc.bottom - S(12)};
            HBRUSH pb = CreateSolidBrush(RGB(0x20, 0x21, 0x24));
            HPEN pen = CreatePen(PS_SOLID, 1, RGB(0x33, 0x34, 0x3A));
            HGDIOBJ ob = SelectObject(dc, pb), op = SelectObject(dc, pen);
            RoundRect(dc, panel.left, panel.top, panel.right, panel.bottom,
                      S(16), S(16));
            // 输入框/列表/日志描边
            HBRUSH eb = CreateSolidBrush(RGB(0x2A, 0x2B, 0x2F));
            SelectObject(dc, eb);
            for (auto& fr : g_frameRects)
                RoundRect(dc, fr.left, fr.top, fr.right, fr.bottom,
                          S(10), S(10));
            SelectObject(dc, ob); SelectObject(dc, op);
            DeleteObject(pb); DeleteObject(eb); DeleteObject(pen);
            return 1;
        }
        case WM_CTLCOLORSTATIC: {
            HDC dc = (HDC)wp;
            HWND h = (HWND)lp;
            // 只读/禁用 EDIT 也走这里（日志框就是只读）：给输入框配色，
            // 否则透明底+空刷子在 WS_CLIPCHILDREN 下底色没人刷，白底白字、
            // 滚动重绘重叠。标签一律实心面板色底，不用透明。
            bool isLog = h == g_logEdit;
            bool isEdit = isLog || h == g_server || h == g_key ||
                          h == g_label || h == g_proxy;
            static HBRUSH panelBr = CreateSolidBrush(RGB(0x20, 0x21, 0x24));
            static HBRUSH winBr = CreateSolidBrush(RGB(0x1A, 0x1B, 0x1E));
            static HBRUSH editBr = CreateSolidBrush(RGB(0x2A, 0x2B, 0x2F));
            static HBRUSH logBr = CreateSolidBrush(RGB(0x17, 0x18, 0x1A));
            if (isEdit) {
                SetBkColor(dc, isLog ? RGB(0x17, 0x18, 0x1A)
                                     : RGB(0x2A, 0x2B, 0x2F));
                SetTextColor(dc, isLog ? RGB(0xD6, 0xDA, 0xE0)
                                       : RGB(0xF2, 0xF3, 0xF5));
                return (LRESULT)(isLog ? logBr : editBr);
            }
            bool onWin = h == g_browserTitle;
            SetBkColor(dc, onWin ? RGB(0x1A, 0x1B, 0x1E)
                                 : RGB(0x20, 0x21, 0x24));
            COLORREF c = h == g_status ? g_statusColor
                       : h == g_title ? RGB(0xF2, 0xF3, 0xF5)
                       : h == g_browserTitle ? RGB(0xE8, 0xE9, 0xEB)
                                             : RGB(0xC3, 0xC9, 0xD1);
            SetTextColor(dc, c);
            return (LRESULT)(onWin ? winBr : panelBr);
        }
        case WM_CTLCOLOREDIT: {
            HDC dc = (HDC)wp;
            bool isLog = (HWND)lp == g_logEdit;
            SetBkColor(dc, isLog ? RGB(0x17, 0x18, 0x1A)
                                 : RGB(0x2A, 0x2B, 0x2F));
            SetTextColor(dc, isLog ? RGB(0xC9, 0xCD, 0xD4)
                                   : RGB(0xF2, 0xF3, 0xF5));
            static HBRUSH b1 = CreateSolidBrush(RGB(0x2A, 0x2B, 0x2F));
            static HBRUSH b2 = CreateSolidBrush(RGB(0x17, 0x18, 0x1A));
            return (LRESULT)(isLog ? b2 : b1);
        }
        case WM_CTLCOLORLISTBOX: {
            HDC dc = (HDC)wp;
            SetBkColor(dc, RGB(0x23, 0x24, 0x28));
            SetTextColor(dc, RGB(0xE8, 0xE9, 0xEB));
            static HBRUSH b = CreateSolidBrush(RGB(0x23, 0x24, 0x28));
            return (LRESULT)b;
        }
        case WM_DRAWITEM: {
            auto* d = (DRAWITEMSTRUCT*)lp;
            if (d->CtlID == 300) drawListRow(d);
            else drawButton(d);
            return TRUE;
        }
        case WM_MEASUREITEM: {
            auto* m = (MEASUREITEMSTRUCT*)lp;
            if (m->CtlID == 300) m->itemHeight = S(30);
            return TRUE;
        }
        case WM_SIZE:
            layoutMain();
            return 0;
        case WM_GETMINMAXINFO: {
            auto* mmi = (MINMAXINFO*)lp;
            mmi->ptMinTrackSize.x = S(1024);
            mmi->ptMinTrackSize.y = S(780);
            return 0;
        }
        case WM_DPICHANGED: {
            g_dpi = HIWORD(wp);
            if (g_dpi < 96) g_dpi = 96;
            applyFonts();
            RECT* r = (RECT*)lp;
            SetWindowPos(hwnd, nullptr, r->left, r->top,
                         r->right - r->left, r->bottom - r->top,
                         SWP_NOZORDER | SWP_NOACTIVATE);
            layoutMain();
            return 0;
        }
        case WM_COMMAND: {
            int id = LOWORD(wp);
            if (id == 100 || id == IDOK) { if (g_state < 2) onButton(hwnd); }
            else if (id == 101) onTestConnection(hwnd);
            else if (id == 102) onOpenWorkbench();
            else if (id == 103) onCancel();
            else if (id >= 107 && id <= 109) {
                if (!g_guiBatchRunning && g_state == 0)
                    applyProxyMode(id - 107, true);
            }
            else if (id == 110) onTestProxy(hwnd);
            else if (id == 104) {
                g_keyVisible = !g_keyVisible;
                SendMessageW(g_key, EM_SETPASSWORDCHAR,
                             g_keyVisible ? 0 : (WPARAM)L'●', 0);
                SetWindowTextW(g_show, u8w(g_keyVisible ? "隐藏" : "显示").c_str());
                InvalidateRect(g_key, nullptr, TRUE);
            }
            return 0;
        }
        case WM_SET_STATUS: {
            auto* p = (std::wstring*)lp;
            std::string u = wu8(*p);
            g_statusColor = statusColorFor(u);
            SetWindowTextW(g_status, p->c_str());
            InvalidateRect(g_status, nullptr, TRUE);
            appendLog(*p);
            delete p;
            return 0;
        }
        case WM_LOG: {
            auto* p = (std::wstring*)lp;
            appendLog(*p);
            delete p;
            return 0;
        }
        case WM_BROWSER_TITLE: {
            auto* p = (std::wstring*)lp;
            if (g_browserTitle) SetWindowTextW(g_browserTitle, p->c_str());
            delete p;
            return 0;
        }
        case WM_MCP_ACTION: {
            auto* a = (McpAction*)lp;
            if (a->action == "fill" || a->action == "open") {
                if (!a->server.empty()) SetWindowTextW(g_server, u8w(a->server).c_str());
                if (!a->label.empty()) SetWindowTextW(g_label, u8w(a->label).c_str());
                a->result = "已填服务地址与标签";
            }
            if (a->action == "open") {
                if (g_state == 0) { onButton(hwnd); a->result = "已打开登录页，请在内置浏览器登录 muse.ai"; }
                else a->result = "已有登录进行中";
            } else if (a->action == "sync") {
                if (g_state == 1) { onButton(hwnd); a->result = "已点同步"; }
                else a->result = "当前不在等待登录状态，无法同步";
            } else if (a->action == "status") {
                a->result = std::string("{\"state\":") + std::to_string(g_state.load()) +
                    ",\"label\":\"" + jsonEsc(g_curLabel) + "\",\"server\":\"" +
                    jsonEsc(getText(g_server)) + "\",\"status\":\"" +
                    jsonEsc(getText(g_status)) + "\"}";
            } else if (a->action == "accounts") {
                a->result = "[";
                for (size_t i = 0; i < g_listRows.size(); i++) {
                    auto& r = g_listRows[i];
                    if (i) a->result += ",";
                    a->result += "{\"label\":\"" + jsonEsc(r.label) + "\",\"email\":\"" +
                        jsonEsc(r.email) + "\",\"status\":\"" + jsonEsc(r.status) +
                        "\",\"msg\":\"" + jsonEsc(r.msg) + "\"}";
                }
                a->result += "]";
            }
            return 0;
        }
        case WM_POOL_STATUS:
            refreshPoolStatus();
            return 0;
        case WM_BATCH_ITEM: {
            auto* u = (BatchItemUpdate*)lp;
            if (u->idx >= 0 && u->idx < (int)g_listRows.size()) {
                g_listRows[u->idx].status = u->status;
                g_listRows[u->idx].msg = u->msg;
                refreshList();
                if (u->status == "running")
                    SendMessageW(g_list, LB_SETTOPINDEX, u->idx, 0);
            }
            delete u;
            return 0;
        }
        case WM_BATCH_DONE: {
            g_guiBatchRunning = false;
            int failN = (int)wp;
            int okN = 0;
            for (auto& r : g_listRows) if (r.status == "ok") okN++;
            resetIdle("");
            std::string msg = failN == 0
                ? "✓ 批量完成：全部 " + std::to_string(okN) + " 个账号已同步。"
                : "批量完成：成功 " + std::to_string(okN) + "，失败 " +
                  std::to_string(failN) + "（看列表和日志，失败原因已标明）。";
            g_statusColor = statusColorFor(msg);
            SetWindowTextW(g_status, u8w(msg).c_str());
            InvalidateRect(g_status, nullptr, TRUE);
            setPlaceholder("批量完成",
                "成功 " + std::to_string(okN) + " 个，失败 " +
                std::to_string(failN) + " 个。\n"
                "失败的看左侧列表和日志区原因，改好后可再次批量。");
            setBrowserTitle("内置浏览器 · muse.ai");
            refreshPoolStatus();
            return 0;
        }
        case WM_OPEN_WEBVIEW: {
            auto* req = (WebViewReq*)lp;
            req->result = openEmbeddedBrowser(GetModuleHandleW(nullptr),
                                              req->label, req->proxy);
            SetEvent(req->done);
            return 0;
        }
        case WM_CLOSE_WEBVIEW: {
            closeWebView();
            if (g_guiBatchRunning)
                setPlaceholder("批量上号中",
                    "正在处理下一个账号，进度看左侧列表和日志区。");
            if (lp) SetEvent((HANDLE)lp);
            return 0;
        }
        case WM_SINGLE_PROXY_DONE: {
            auto* res = (SingleProxyResult*)lp;
            bool cancelled = g_singleAllocCancel.load();
            g_singleAllocPendingFwd = false;
            if (!cancelled) {
                if (res->ok) {
                    openLoginWithProxy(res->label, res->proxy);
                } else {
                    upsertListRow(res->label, "", "fail", res->err);
                    g_statusColor = statusColorFor("✗");
                    SetWindowTextW(g_status, u8w("✗ " + res->err).c_str());
                    InvalidateRect(g_status, nullptr, TRUE);
                    logLine("✗ " + res->label + "：" + res->err);
                    resetIdle("");
                }
            }
            delete res;
            return 0;
        }
        case WM_TEST_DONE:
            EnableWindow(g_test, TRUE);
            SetWindowTextW(g_test, u8w("测试连接").c_str());
            return 0;
        case WM_PROXY_DONE:
            g_proxyTestRunning = false;
            EnableWindow(g_testProxy, TRUE);
            SetWindowTextW(g_testProxy, u8w(proxyTestLabel(g_proxyMode)).c_str());
            refreshPoolStatus();
            return 0;
        case WM_SYNC_DONE: {
            std::string u = getText(g_status);
            g_statusColor = statusColorFor(u);
            InvalidateRect(g_status, nullptr, TRUE);
            bool ok = u.rfind("✓", 0) == 0;
            upsertListRow(g_curLabel, "", ok ? "ok" : "fail",
                          ok ? "已同步" : u);
            if (g_useWebView || g_browserWnd) closeWebView();
            setPlaceholder("内置浏览器",
                "在左侧填好服务地址和 API Key，点「登录并同步」，\n"
                "这里会打开 muse.ai 登录页，登录后自动同步到账号池。");
            setBrowserTitle("内置浏览器 · muse.ai");
            resetIdle("");
            return 0;
        }
        case WM_UPDATE_AVAIL: {
            auto* p = (std::wstring*)lp;
            std::string s = wu8(*p);
            delete p;
            size_t bar = s.find('|');
            std::string tag = s.substr(0, bar);
            std::string url = bar == std::string::npos ? "" : s.substr(bar + 1);
            logLine("… 发现新版 " + tag + "（当前 " + kAppVersion +
                    "），下载页：" + url);
            if (MessageBoxW(hwnd,
                    u8w("发现新版 " + tag + "（当前 " + kAppVersion +
                        "）。\n打开下载页吗？不更新也能继续用。").c_str(),
                    u8w("Muse 账号登录器").c_str(),
                    MB_YESNO | MB_ICONINFORMATION) == IDYES &&
                !url.empty())
                ShellExecuteW(nullptr, L"open", u8w(url).c_str(), nullptr,
                              nullptr, SW_SHOWNORMAL);
            return 0;
        }
        case WM_CLOSE:
            if (g_guiBatchRunning && !g_batchCancel) {
                onCancel();
                logLine("… 已请求取消批量队列；再点一次关闭可强制退出");
                return 0;
            }
            if (g_singleAllocPendingFwd) {
                g_singleAllocCancel = true;
                g_singleAllocPendingFwd = false;
            }
            if (g_useWebView || g_browserWnd) closeWebView();
            if (g_proc.hProcess) {
                TerminateProcess(g_proc.hProcess, 0);
                CloseHandle(g_proc.hProcess); CloseHandle(g_proc.hThread);
                g_proc = {};
            }
            stopLocalProxy();
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

int WINAPI WinMain(HINSTANCE hi, HINSTANCE, LPSTR, int show) {
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED); // WebView2 需要 STA
    WSADATA wsa; WSAStartup(MAKEWORD(2, 2), &wsa);
    {   // 命令行批量/状态模式（Muse 操控）
        int argc = 0;
        LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
        Config cfg = loadConfig();
        std::string txt, server = cfg.server, key = cfg.key;
        BatchOpts opts;
        opts.poolMode = cfg.proxyMode;
        opts.singleProxy = cfg.proxy;
        opts.poolText = cfg.proxyPool;
        opts.extractUrl = cfg.proxyExtract;
        bool batch = false, statusOnly = false;
        for (int i = 1; argv && i < argc; i++) {
            std::string a = wu8(argv[i]);
            auto next = [&]() { return i + 1 < argc ? wu8(argv[++i]) : std::string(); };
            if (a == "--batch") { batch = true; txt = next(); }
            else if (a == "--status") statusOnly = true;
            else if (a == "--server") server = next();
            else if (a == "--key") key = next();
            else if (a == "--timeout") opts.timeoutSec = atoi(next().c_str());
            else if (a == "--interval") opts.intervalSec = atoi(next().c_str());
            else if (a == "--retries") opts.retries = atoi(next().c_str());
            else if (a == "--engine") opts.engine = next();
            else if (a == "--status-file") g_statusFile = next();
            else if (a == "--delete-input") opts.deleteInput = true;
            else if (a == "--proxy") {
                opts.singleProxy = next();
                opts.poolMode = 0;
            } else if (a == "--proxy-pool") {
                std::string path = next();
                FILE* f = _wfopen(u8w(path).c_str(), L"rb");
                if (f) {
                    char buf[8192]; size_t n;
                    opts.poolText.clear();
                    while ((n = fread(buf, 1, sizeof(buf), f)) > 0)
                        opts.poolText.append(buf, n);
                    fclose(f);
                }
                opts.poolMode = 1;
            } else if (a == "--proxy-extract") {
                opts.extractUrl = next();
                opts.poolMode = 2;
            }
        }
        if (opts.timeoutSec <= 0) opts.timeoutSec = 300;
        if (opts.intervalSec < 0) opts.intervalSec = 0;
        if (opts.retries < 0) opts.retries = 0;
        if (statusOnly) return printBatchStatus();
        if (batch) return runBatch(txt, normalizeServer(server), key, opts);
    }
    // GUI 单窗口（冷启动不初始化 WebView2，首次登录才延迟加载）
    g_guiMode = true;
    if (HMODULE u32 = GetModuleHandleW(L"user32.dll")) {
        using Fn = BOOL(WINAPI*)(HANDLE);
        if (auto fn = (Fn)GetProcAddress(u32, "SetProcessDpiAwarenessContext"))
            fn((HANDLE)-4); // PER_MONITOR_AWARE_V2
    }
    {
        HDC dc = GetDC(nullptr);
        g_dpi = GetDeviceCaps(dc, LOGPIXELSX);
        ReleaseDC(nullptr, dc);
        if (g_dpi < 96) g_dpi = 96;
    }
    WNDCLASSW wc{};
    wc.lpfnWndProc = WndProc; wc.hInstance = hi;
    wc.lpszClassName = L"MuseLogin";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hIcon = LoadIconW(hi, MAKEINTRESOURCEW(1));
    wc.hbrBackground = CreateSolidBrush(RGB(0x1A, 0x1B, 0x1E));
    RegisterClassW(&wc);
    // 右侧内嵌浏览器区域的窗口类（与 openEmbeddedBrowser 共用）
    WNDCLASSW bc{};
    bc.lpfnWndProc = BrowserWndProc; bc.hInstance = hi;
    bc.lpszClassName = L"MuseLoginBrowser";
    bc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    bc.hIcon = LoadIconW(hi, MAKEINTRESOURCEW(1));
    bc.hbrBackground = CreateSolidBrush(RGB(0x23, 0x24, 0x28));
    RegisterClassW(&bc);
    const int W = 1280, H = 820;
    RECT wr = {0, 0, S(W), S(H)};
    AdjustWindowRect(&wr, WS_OVERLAPPEDWINDOW, FALSE);
    int ww = wr.right - wr.left, wh = wr.bottom - wr.top;
    int x = (GetSystemMetrics(SM_CXSCREEN) - ww) / 2;
    int y = (GetSystemMetrics(SM_CYSCREEN) - wh) / 2;
    if (x < 0) x = 0;
    if (y < 0) y = 0;
    HWND hwnd = CreateWindowExW(0, L"MuseLogin",
        u8w("Muse 账号登录器").c_str(),
        WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, x, y, ww, wh,
        nullptr, nullptr, hi, nullptr);
    g_mainWnd = hwnd;
    Config cfg = loadConfig();
    g_cfgProxy.clear(); g_cfgProxyPool.clear(); g_cfgProxyExtract.clear();
    g_proxyMode = 0;
    auto addCtl = [&](HWND h, int kind) {
        g_fontControls.push_back({h, kind});
        return h;
    };
    auto label = [&](const char* t, int kind = 1) {
        HWND h = CreateWindowExW(0, L"STATIC", u8w(t).c_str(),
            WS_CHILD | WS_VISIBLE, 0, 0, 10, 10, hwnd, nullptr, hi, nullptr);
        return addCtl(h, kind);
    };
    auto edit = [&](const std::string& t, bool pwd, const char* cue,
                    bool multiline = false) {
        DWORD style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL |
                      (pwd ? ES_PASSWORD : 0) |
                      (multiline ? (ES_MULTILINE | ES_AUTOVSCROLL |
                                    WS_VSCROLL | ES_WANTRETURN) : 0);
        HWND h = CreateWindowExW(0, L"EDIT", u8w(t).c_str(), style,
            0, 0, 10, 10, hwnd, nullptr, hi, nullptr);
        addCtl(h, 0);
        SendMessageW(h, EM_SETMARGINS, EC_LEFTMARGIN | EC_RIGHTMARGIN,
                     MAKELPARAM(S(10), S(10)));
        if (cue) SendMessageW(h, 0x1501 /*EM_SETCUEBANNER*/, TRUE,
                              (LPARAM)u8w(cue).c_str());
        return h;
    };
    auto button = [&](const char* t, int id) {
        HWND b = CreateWindowExW(0, L"BUTTON", u8w(t).c_str(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
            0, 0, 10, 10, hwnd, (HMENU)(INT_PTR)id, hi, nullptr);
        return addCtl(b, 0);
    };
    g_title = label("Muse 账号登录器", 2);
    g_subtitle = label("右侧内置浏览器登录 muse.ai，自动同步到工作台账号池");
    g_lblServer = label("服务地址");
    g_server = edit(cfg.server, false, "http://127.0.0.1:18610 或你的域名");
    g_lblKey = label("API Key（工作台管理密钥）");
    g_key = edit(cfg.key, true, "首次运行控制台打印的管理密钥");
    g_show = button("显示", 104);
    g_lblLabel = label("账号标签（留空自动生成，同标签覆盖更新）");
    g_label = edit("", false, "如 muse-01");
    g_testProxy = button("测试代理", 110);
    g_poolStatus = label("");
    g_btn = button("登录并同步", 100);
    g_test = button("测试连接", 101);
    g_open = button("打开工作台", 102);
    g_cancel = button("取消", 103);
    EnableWindow(g_cancel, FALSE);
    g_status = label("填好点「登录并同步」；配置保存在 exe 同目录 config.json。");
    g_lblList = label("账号列表");
    g_list = CreateWindowExW(0, L"LISTBOX", L"",
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_VSCROLL |
        LBS_OWNERDRAWFIXED | LBS_HASSTRINGS | LBS_NOTIFY,
        0, 0, 10, 10, hwnd, (HMENU)(INT_PTR)300, hi, nullptr);
    addCtl(g_list, 1);
    SendMessageW(g_list, LB_SETITEMHEIGHT, 0, S(30));
    g_lblLog = label("日志");
    g_logEdit = CreateWindowExW(0, L"EDIT", L"",
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_VSCROLL |
        ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL,
        0, 0, 10, 10, hwnd, (HMENU)(INT_PTR)301, hi, nullptr);
    addCtl(g_logEdit, 3);
    SendMessageW(g_logEdit, EM_SETMARGINS, EC_LEFTMARGIN | EC_RIGHTMARGIN,
                 MAKELPARAM(S(8), S(8)));
    g_browserTitle = label("内置浏览器 · muse.ai", 0);
    g_browserHost = CreateWindowExW(0, L"MuseLoginBrowser", L"",
        WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
        0, 0, 10, 10, hwnd, nullptr, hi, nullptr);
    applyFonts();
    applyProxyMode(g_proxyMode, false);
    layoutMain();
    ShowWindow(hwnd, show);
    UpdateWindow(hwnd);
    logLine(std::string("Muse 账号登录器 v") + kAppVersion +
            " 已启动：左侧配置，右侧内置浏览器登录；批量逐号自动分配代理。");
    std::thread(mcpServerThread).detach();
    checkForUpdate(); // 后台查新版，不阻塞启动
    MSG m;
    while (GetMessageW(&m, nullptr, 0, 0)) {
        HWND focus = GetFocus();
        bool inTextArea = focus == g_logEdit || focus == g_list ||
                          focus == g_proxy;
        if (inTextArea && m.message == WM_KEYDOWN && m.wParam == VK_RETURN) {
            TranslateMessage(&m); DispatchMessageW(&m);
        } else if (!IsDialogMessageW(hwnd, &m)) {
            TranslateMessage(&m); DispatchMessageW(&m);
        }
    }
    return 0;
}
