// Muse 账号登录器（原生 Win32 单文件 exe）
// 界面四项：服务地址、API Key、账号标签、代理地址；白色卡片主题、DPI 自适应。
// 流程：内置 WebView2 窗口登录 muse.ai（系统 Edge WebView2 运行时，
// 不打包 Chromium；每号独立 userDataFolder 隔离）-> CookieManager 取
// cookie（含 HttpOnly）-> 检测到登录自动同步服务器账号池。
// WebView2Loader.dll 构建时嵌入 exe（见 fetch_webview2_loader.ps1 生成的
// webview2_loader_bytes.h，运行时释放到 %LOCALAPPDATA% 再加载）；
// 没有 loader 或系统无 WebView2 运行时时，回退旧的隔离 Edge/Chrome
// 容器 + CDP 取 cookie。批量模式逐个走内置浏览器队列（无 WebView2 回退容器），
// 命令行 --batch 供 Muse 操控，状态写 batch-status.json，密码不进日志。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <functional>
#include <winhttp.h>
#include <shellapi.h>
#include <commdlg.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <string>
#include <vector>
#include <thread>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <random>

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "shell32.lib")

static HWND g_server, g_key, g_label, g_proxy, g_btn, g_status;
static HWND g_test, g_open, g_show, g_cancel, g_batchFile, g_batchPaste;
static int g_dpi = 96;
static COLORREF g_statusColor = RGB(0x4E, 0x59, 0x69);
static bool g_keyVisible = false;
static std::atomic<int> g_state{0}; // 0 idle, 1 waiting login, 2 syncing
static PROCESS_INFORMATION g_proc{};
static int g_port = 0;
static std::string g_curLabel;
#define WM_SET_STATUS (WM_APP + 1)
#define WM_SYNC_DONE  (WM_APP + 2)
#define WM_TEST_DONE  (WM_APP + 3)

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
static void setStatus(const std::string& s) {
    auto* p = new std::wstring(u8w(s));
    PostMessageW(GetParent(g_status), WM_SET_STATUS, 0, (LPARAM)p);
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
static std::string findBrowser() {
    const char* cands[] = {
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    };
    for (auto c : cands)
        if (GetFileAttributesW(u8w(c).c_str()) != INVALID_FILE_ATTRIBUTES) return c;
    char local[MAX_PATH];
    if (GetEnvironmentVariableA("LOCALAPPDATA", local, MAX_PATH)) {
        std::string p = std::string(local) + "\\Google\\Chrome\\Application\\chrome.exe";
        if (GetFileAttributesW(u8w(p).c_str()) != INVALID_FILE_ATTRIBUTES) return p;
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
struct Config { std::string server, key, proxy; };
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
    v = jsonStr(content, "proxy", found); if (found) c.proxy = v;
    return c;
}
static void saveConfig(const std::string& server, const std::string& key,
                       const std::string& proxy) {
    FILE* f = _wfopen(u8w(exeDir() + "\\config.json").c_str(), L"wb");
    if (!f) return;
    std::string out = "{\n  \"server\": \"" + jsonEscape(server) +
        "\",\n  \"api_key\": \"" + jsonEscape(key) +
        "\",\n  \"proxy\": \"" + jsonEscape(proxy) + "\"\n}\n";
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
    if (!found) { err = "浏览器 CDP 未就绪"; return false; }
    size_t p = wsUrl.find("/devtools/");
    std::string path = p == std::string::npos ? "/" : wsUrl.substr(p);
    WS ws;
    if (!ws.connectTo(port, path)) { err = "CDP WebSocket 连接失败"; return false; }
    ws.sendFrame(0x1, "{\"id\":1,\"method\":\"Network.getCookies\","
                      "\"params\":{\"urls\":[\"https://muse.ai/\","
                      "\"https://www.muse.ai/\"]}}");
    std::string resp;
    bool ok = false;
    for (int i = 0; i < 20 && ws.recvText(resp); i++)
        if (resp.find("\"id\":1") != std::string::npos) { ok = true; break; }
    ws.close();
    if (!ok) { err = "CDP 取 cookie 无响应"; return false; }
    // 逐个 cookie 对象解析（字符串感知的大括号匹配）
    size_t arr = resp.find("\"cookies\"");
    if (arr == std::string::npos) { err = "响应里没有 cookies"; return false; }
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
    err = "未读到核心 cookie hatch_sess：容器可能还没登录 muse.ai，或登录已失效";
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
        if (!proxy.empty()) {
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
    err = code == 0 ? "连不上服务器（检查服务地址）"
                    : "同步失败 HTTP " + std::to_string(code) + "：" +
                      resp.substr(0, 200);
    return false;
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
              std::to_string(cookies.size()) + " 条 cookie），登录态保存在本地容器。";
    if (g_proc.hProcess) {
        TerminateProcess(g_proc.hProcess, 0);
        CloseHandle(g_proc.hProcess); CloseHandle(g_proc.hThread);
        g_proc = {};
    }
    setStatus(msg);
    PostMessageW(GetParent(g_btn), WM_SYNC_DONE, 0, 0);
}

static void lockInputs(bool lock) {
    for (HWND h : {g_server, g_key, g_label, g_proxy, g_test, g_open, g_show,
                   g_batchFile, g_batchPaste})
        if (h) EnableWindow(h, !lock);
    if (g_cancel) EnableWindow(g_cancel, lock && g_state == 1);
}
static void resetIdle(const std::string& status) {
    g_state = 0;
    EnableWindow(g_btn, TRUE);
    SetWindowTextW(g_btn, u8w("登录并同步").c_str());
    lockInputs(false);
    if (!status.empty()) SetWindowTextW(g_status, u8w(status).c_str());
}
static void onCancel();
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

static HWND g_mainWnd = nullptr, g_browserWnd = nullptr;
static void* g_wvEnv = nullptr;        // ICoreWebView2Environment
static void* g_wvController = nullptr; // ICoreWebView2Controller
static void* g_wvView = nullptr;       // ICoreWebView2
static bool g_useWebView = false;
static bool g_cookieBusy = false;
static bool g_sessSnapshotDone = false;
static std::string g_initialSess;
static std::string g_loginServer, g_loginKey, g_loginProxy;
// 批量队列上下文（命令行 --batch / GUI 批量按钮共用）
static bool g_batchActive = false, g_batchDone = false, g_batchOk = false;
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
    static HRESULT STDMETHODCALLTYPE getEmpty(WvEnvOptions*, LPWSTR* v) {
        return dupStr(L"", v);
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
            (const void*)&getEmpty, (const void*)&putIgnore,   // Language
            (const void*)&getEmpty, (const void*)&putIgnore,   // TargetCompatibleBrowserVersion
            (const void*)&getBool, (const void*)&putBool};     // AllowSingleSignOn...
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
    std::vector<std::string> paths = {
        exeDir() + "\\WebView2Loader.dll",
        appDataDir() + "\\WebView2Loader.dll"};
#ifdef HAVE_EMBEDDED_WV2_LOADER
    {   // 嵌入的 loader 释放到 %LOCALAPPDATA%（单文件分发）
        ensureDir(appDataDir());
        std::string dst = paths[1];
        if (GetFileAttributesW(u8w(dst).c_str()) == INVALID_FILE_ATTRIBUTES) {
            FILE* f = _wfopen(u8w(dst).c_str(), L"wb");
            if (f) {
                fwrite(kWebView2LoaderDll, 1, sizeof(kWebView2LoaderDll), f);
                fclose(f);
            }
        }
    }
#endif
    for (auto& p : paths) {
        HMODULE m = LoadLibraryW(u8w(p).c_str());
        if (!m) continue;
        auto ver = (GetVersionFn)GetProcAddress(
            m, "GetAvailableCoreWebView2BrowserVersionString");
        LPWSTR v = nullptr;
        if (!ver || FAILED(ver(nullptr, &v)) || !v) continue; // 无运行时
        CoTaskMemFree(v);
        fn = (CreateEnvFn)GetProcAddress(
            m, "CreateCoreWebView2EnvironmentWithOptions");
        if (fn) return fn;
    }
    return nullptr;
}

static void closeWebView() {
    if (g_browserWnd) KillTimer(g_browserWnd, 1);
    if (g_wvController) {
        vfn<HRESULT(STDMETHODCALLTYPE*)(void*)>(g_wvController, 24)(g_wvController);
    }
    comRelease(g_wvView); g_wvView = nullptr;
    comRelease(g_wvController); g_wvController = nullptr;
    comRelease(g_wvEnv); g_wvEnv = nullptr;
    if (g_browserWnd) { DestroyWindow(g_browserWnd); g_browserWnd = nullptr; }
    g_useWebView = false;
    g_cookieBusy = false;
}

static void syncCookiesAndClose(std::vector<Cookie> cookies) {
    g_state = 2;
    lockInputs(true);
    EnableWindow(g_btn, FALSE);
    SetWindowTextW(g_btn, u8w("同步中…").c_str());
    SetWindowTextW(g_status, u8w("检测到登录，正在同步 cookie…").c_str());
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
                std::string err, note;
                g_batchOk = syncToServer(g_loginServer, g_loginKey, g_curLabel,
                                         cookies, err, note, g_loginProxy);
                g_batchMsg = g_batchOk
                    ? note + "（" + std::to_string(cookies.size()) + " 条 cookie）"
                    : err;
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
                    setStatus("✗ 还没读到登录 cookie，请在内置浏览器里登录 muse.ai 后再点同步。");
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

static LRESULT CALLBACK BrowserWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_SIZE:
            if (g_wvController) {
                RECT rc; GetClientRect(hwnd, &rc);
                vfn<HRESULT(STDMETHODCALLTYPE*)(void*, RECT)>(g_wvController, 6)(
                    g_wvController, rc);
            }
            return 0;
        case WM_TIMER:
            if (wp == 1) {
                if (g_batchActive) webViewAutofill();
                requestWebViewCookies(false);
            }
            return 0;
        case WM_CLOSE:
            if (g_batchActive) {
                g_batchOk = false; g_batchDone = true;
                g_batchMsg = "窗口被关闭，已跳过";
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

// 打开内置浏览器登录；返回 false 表示无 loader/运行时，调用方回退容器。
static bool openEmbeddedBrowser(HINSTANCE hi, const std::string& label,
                                const std::string& proxy) {
    CreateEnvFn createEnv = loadWebView2Loader();
    if (!createEnv) return false;
    static bool classReg = false;
    if (!classReg) {
        WNDCLASSW wc{};
        wc.lpfnWndProc = BrowserWndProc; wc.hInstance = hi;
        wc.lpszClassName = L"MuseLoginBrowser";
        wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
        wc.hIcon = LoadIcon(nullptr, IDI_APPLICATION);
        RegisterClassW(&wc);
        classReg = true;
    }
    int bw = MulDiv(1100, g_dpi, 96), bh = MulDiv(800, g_dpi, 96);
    int x = (GetSystemMetrics(SM_CXSCREEN) - bw) / 2;
    int y = (GetSystemMetrics(SM_CYSCREEN) - bh) / 2;
    g_browserWnd = CreateWindowExW(0, L"MuseLoginBrowser",
        u8w("登录 muse.ai（内置浏览器 · " + label + "）").c_str(),
        WS_OVERLAPPEDWINDOW, x, y, bw, bh, nullptr, nullptr, hi, nullptr);
    if (!g_browserWnd) return false;
    ShowWindow(g_browserWnd, SW_SHOWNORMAL);
    UpdateWindow(g_browserWnd);

    std::string userData = appDataDir() + "\\profiles-webview2\\" + label;
    ensureDir(userData);
    auto* options = new WvEnvOptions();
    // 代理：Chromium --proxy-server 不支持 URL 内账密，带账密时不传，
    // 避免登录页直接打不开（代理仍按原流程绑定到服务器账号）。
    if (!proxy.empty() && proxy.find('@') == std::string::npos)
        options->args = u8w("--proxy-server=" + proxy);
    g_sessSnapshotDone = false;
    g_initialSess.clear();
    auto* envHandler = new WvHandler(IID_EnvDone,
        [](HRESULT hr, void* env) -> HRESULT {
            if (FAILED(hr) || !env || !g_browserWnd) {
                if (g_batchActive) { g_batchMsg = "内置浏览器环境创建失败"; g_batchDone = true; }
                else { setStatus("✗ 内置浏览器环境创建失败，请重试或检查 WebView2 运行时。");
                       if (g_state == 1) onCancel(); }
                return S_OK;
            }
            g_wvEnv = env;
            // env 引用由回调转移给我们，closeWebView 时释放
            auto* ctrlHandler = new WvHandler(IID_CtrlDone,
                [](HRESULT hr2, void* ctrl) -> HRESULT {
                    if (FAILED(hr2) || !ctrl || !g_browserWnd) {
                        if (g_batchActive) { g_batchMsg = "内置浏览器创建失败"; g_batchDone = true; }
                        else { setStatus("✗ 内置浏览器创建失败，请重试。");
                               if (g_state == 1) onCancel(); }
                        return S_OK;
                    }
                    g_wvController = ctrl;
                    RECT rc; GetClientRect(g_browserWnd, &rc);
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, RECT)>(ctrl, 6)(ctrl, rc);
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, BOOL)>(ctrl, 4)(ctrl, TRUE);
                    void* view = nullptr;
                    vfn<HRESULT(STDMETHODCALLTYPE*)(void*, void**)>(ctrl, 25)(
                        ctrl, &view);
                    g_wvView = view;
                    if (view)
                        vfn<HRESULT(STDMETHODCALLTYPE*)(void*, LPCWSTR)>(view, 5)(
                            view, L"https://muse.ai");
                    SetTimer(g_browserWnd, 1, 3000, nullptr);
                    return S_OK;
                });
            HRESULT hr3 = vfn<HRESULT(STDMETHODCALLTYPE*)(void*, HWND, void*)>(
                env, 3)(env, g_browserWnd, ctrlHandler);
            ctrlHandler->Release(ctrlHandler);
            if (FAILED(hr3)) {
                if (g_batchActive) { g_batchMsg = "内置浏览器创建失败"; g_batchDone = true; }
                else { setStatus("✗ 内置浏览器创建失败，请重试。");
                       if (g_state == 1) onCancel(); }
            }
            return S_OK;
        });
    HRESULT hr = createEnv(nullptr, u8w(userData).c_str(), options, envHandler);
    envHandler->Release(envHandler);
    options->Release(options);
    if (FAILED(hr)) {
        DestroyWindow(g_browserWnd); g_browserWnd = nullptr;
        return false;
    }
    g_useWebView = true;
    return true;
}

static void onCancel() {
    if (g_state != 1) return;
    if (g_useWebView || g_browserWnd) closeWebView();
    if (g_proc.hProcess) {
        TerminateProcess(g_proc.hProcess, 0);
        CloseHandle(g_proc.hProcess); CloseHandle(g_proc.hThread);
        g_proc = {};
    }
    resetIdle("已取消，浏览器容器已关闭。改好再点「登录并同步」。");
}
static void onOpenWorkbench() {
    std::string server = normalizeServer(getText(g_server));
    if (server.empty()) {
        SetWindowTextW(g_status, u8w("先填服务地址。").c_str());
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
    std::thread([hwnd, server, key]() {
        std::string resp;
        int code = httpRequest(server, key, L"GET", "/admin/accounts", "", resp);
        std::string msg;
        if (code == 200) msg = "✓ 连接正常，API Key 有效，可以上号。";
        else if (code == 401 || code == 403)
            msg = "✗ 服务器通了，但 API Key 不对（工作台管理密钥）。";
        else if (code == 0)
            msg = "✗ 连不上服务器，检查服务地址、端口和网络。";
        else msg = "✗ 服务器返回 HTTP " + std::to_string(code) + "。";
        setStatus(msg);
        PostMessageW(hwnd, WM_TEST_DONE, 0, 0);
    }).detach();
}

static void onButton(HWND hwnd) {
    if (g_state == 0) {
        std::string server = normalizeServer(getText(g_server));
        std::string key = trimCopy(getText(g_key));
        std::string proxy = trimCopy(getText(g_proxy));
        std::string label = safeLabel(trimCopy(getText(g_label)));
        if (server.empty() || key.empty()) {
            SetWindowTextW(g_status, u8w("服务地址和 API Key 都要填。").c_str());
            SetFocus(server.empty() ? g_server : g_key);
            return; // 没填全不写 config，避免把已保存的配置冲掉
        }
        SetWindowTextW(g_server, u8w(server).c_str());
        if (label.empty()) {
            std::mt19937 rng((unsigned)GetTickCount() ^ (unsigned)GetCurrentProcessId());
            label = "muse-" + std::to_string(1000 + rng() % 9000);
        }
        SetWindowTextW(g_label, u8w(label).c_str());
        saveConfig(server, key, proxy);
        g_curLabel = label;
        g_loginServer = server; g_loginKey = key; g_loginProxy = proxy;
        // 优先内置浏览器（WebView2）；无 loader/运行时回退隔离容器
        if (openEmbeddedBrowser(GetModuleHandleW(nullptr), label, proxy)) {
            g_state = 1;
            lockInputs(true);
            SetWindowTextW(g_btn, u8w("登录完成，同步").c_str());
            SetWindowTextW(g_status, u8w("已打开内置浏览器，请登录 muse.ai，"
                "检测到登录会自动同步，也可回来点「登录完成，同步」。").c_str());
            return;
        }
        std::string browser = findBrowser();
        if (browser.empty()) {
            SetWindowTextW(g_status, u8w("✗ 未找到 Edge/Chrome，请先安装。").c_str());
            return;
        }
        std::string profile = profileDir(label);
        g_port = freePort();
        g_curLabel = label;
        std::wstring cmd = L"\"" + u8w(browser) + L"\" --user-data-dir=\"" +
            u8w(profile) + L"\" --remote-debugging-port=" +
            std::to_wstring(g_port) +
            L" --remote-allow-origins=* --no-first-run --no-default-browser-check "
            L"https://muse.ai";
        STARTUPINFOW si{}; si.cb = sizeof(si);
        if (!CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE, 0,
                            nullptr, nullptr, &si, &g_proc)) {
            SetWindowTextW(g_status, u8w("✗ 浏览器容器启动失败。").c_str());
            return;
        }
        g_state = 1;
        lockInputs(true);
        SetWindowTextW(g_btn, u8w("登录完成，同步").c_str());
        SetWindowTextW(g_status, u8w("已打开隔离容器，请在窗口里登录 muse.ai，"
            "看到聊天界面后回来点「登录完成，同步」（不要退出登录）。").c_str());
    } else if (g_state == 1 && g_useWebView) {
        requestWebViewCookies(true); // 内置浏览器手动同步
    } else if (g_state == 1) {
        g_state = 2;
        lockInputs(true);
        EnableWindow(g_btn, FALSE);
        SetWindowTextW(g_btn, u8w("同步中…").c_str());
        SetWindowTextW(g_status, u8w("正在取 cookie 并同步…").c_str());
        std::thread(syncWorker, normalizeServer(getText(g_server)),
                    trimCopy(getText(g_key)), g_curLabel, g_port,
                    trimCopy(getText(g_proxy))).detach();
    }
    (void)hwnd;
}


// ------------------------------------------------------------ 批量模式（Muse 操控接口）
// 用法: Muse账号登录器.exe --batch accounts.txt [--server <url>] [--key <key>]
//       [--proxy <url>] [--timeout 秒] [--interval 秒] [--retries 次]
//       [--engine auto|webview|container] [--status-file <path>] [--delete-input]
//       Muse账号登录器.exe --status   打印最近一次批量状态 JSON
// server/key/proxy 缺省读 exe 同目录 config.json，Muse 只需传账号文本文件。
// txt 一行一个账号，# 注释，支持（分隔符 | 、Tab、逗号、空格均可）：
//   标签|邮箱|密码|代理        代理可空，缺省用全局代理
//   邮箱|密码|代理             标签自动取邮箱前缀
//   邮箱 密码                  最简格式
//   标签|hatch_sess=...; 其他=...   cookie 行，不登录直接同步
// 逐个开内置浏览器登录（自动填邮箱/密码，验证码/Google 在窗口人工完成），
// 检测到 hatch_sess 自动同步；无 WebView2 回退隔离容器。
// 队列：失败跳过继续下一个，整轮后失败号按 --retries 重试；号间隔
// --interval 秒防风控。进度逐行 stdout + batch.log（邮箱脱敏、绝不写密码），
// 状态 JSON 写 batch-status.json（Muse 轮询查进度），退出码=最终失败数。
static FILE* g_log = nullptr;
static void blog(const std::string& s) {
    printf("%s\n", s.c_str()); fflush(stdout);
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
static bool batchOneContainer(const std::string& server, const std::string& key,
                     const std::string& label, const std::string& email,
                     const std::string& password, int timeoutSec,
                     std::string& msg, const std::string& proxy = "") {
    std::string browser = findBrowser();
    if (browser.empty()) { msg = "未找到 Edge/Chrome"; return false; }
    std::string profile = profileDir(label);
    int port = freePort();
    std::wstring cmd = L"\"" + u8w(browser) + L"\" --user-data-dir=\"" +
        u8w(profile) + L"\" --remote-debugging-port=" + std::to_wstring(port) +
        L" --remote-allow-origins=* --no-first-run --no-default-browser-check ";
    if (!proxy.empty() && proxy.find('@') == std::string::npos)
        cmd += L"--proxy-server=" + u8w(proxy) + L" ";
    cmd += L"https://muse.ai";
    STARTUPINFOW si{}; si.cb = sizeof(si);
    PROCESS_INFORMATION proc{};
    if (!CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE, 0,
                        nullptr, nullptr, &si, &proc)) {
        msg = "浏览器容器启动失败"; return false;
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
          " 秒内未出现 hatch_sess，可能卡在验证码/Google 登录）";
    while ((int)(deadline - GetTickCount()) > 0) {
        Sleep(3000);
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
    return ok;
}
// 内置浏览器逐个登录；返回 -1 表示无 WebView2，调用方回退容器
static int batchOneWebView(const std::string& server, const std::string& key,
                           BatchItem& it, int timeoutSec,
                           const std::string& proxy) {
    g_batchActive = true; g_batchDone = false; g_batchOk = false;
    g_batchMsg.clear(); g_batchEmail = it.email;
    g_batchPassword = it.password; g_batchFillTries = 0;
    g_curLabel = it.label;
    g_loginServer = server; g_loginKey = key; g_loginProxy = proxy;
    g_state = 1;
    if (!openEmbeddedBrowser(GetModuleHandleW(nullptr), it.label, proxy)) {
        g_batchActive = false; g_state = 0;
        g_batchPassword.assign(g_batchPassword.size(), 0);
        g_batchPassword.clear();
        return -1;
    }
    DWORD deadline = GetTickCount() + (DWORD)timeoutSec * 1000;
    while (!g_batchDone && (int)(deadline - GetTickCount()) > 0) {
        MSG m;
        while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&m); DispatchMessageW(&m);
        }
        Sleep(100);
    }
    bool ok = g_batchDone && g_batchOk;
    it.msg = g_batchDone ? g_batchMsg
        : "超时未检测到登录（" + std::to_string(timeoutSec) +
          " 秒内未出现 hatch_sess，可能卡在验证码/Google 登录）";
    closeWebView();
    g_batchActive = false; g_state = 0;
    g_batchPassword.assign(g_batchPassword.size(), 0);
    g_batchPassword.clear(); g_batchEmail.clear();
    return ok ? 1 : 0;
}
struct BatchOpts {
    int timeoutSec = 300, intervalSec = 8, retries = 1;
    std::string engine = "auto"; // auto|webview|container
    bool deleteInput = false;
};
static int runBatch(const std::string& txtPath, const std::string& server,
                    const std::string& key, const BatchOpts& opts,
                    const std::string& proxy = "") {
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
    if (txtPath == "-") { // stdin，Muse 管道传账号文本
        char buf[8192]; size_t n;
        while ((n = fread(buf, 1, sizeof(buf), stdin)) > 0)
            content.append(buf, n);
    } else {
        FILE* in = _wfopen(u8w(txtPath).c_str(), L"rb");
        if (!in) { blog("✗ 打不开 txt：" + txtPath); return 1; }
        char buf[8192]; size_t n;
        while ((n = fread(buf, 1, sizeof(buf), in)) > 0)
            content.append(buf, n);
        fclose(in);
        if (opts.deleteInput) DeleteFileW(u8w(txtPath).c_str());
    }
    if (content.size() >= 3 && (unsigned char)content[0] == 0xEF)
        content.erase(0, 3); // BOM
    std::vector<BatchItem> items;
    int lineNo = 0, badN = 0;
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
    content.assign(content.size(), 0); content.clear(); // 含密码，尽快清内存
    blog("批量上号：共 " + std::to_string(items.size()) + " 个账号，引擎 " +
         opts.engine + "，间隔 " + std::to_string(opts.intervalSec) +
         " 秒，失败重试 " + std::to_string(opts.retries) + " 次");
    writeBatchStatus(items, "running");
    for (int round = 0; round <= opts.retries; round++) {
        bool anyPending = false;
        for (size_t i = 0; i < items.size(); i++) {
            BatchItem& it = items[i];
            if (it.status == "ok") continue;
            if (round > 0 && it.status != "fail") continue;
            anyPending = true;
            if (it.attempts > 0 || i > 0) {
                if (opts.intervalSec > 0) Sleep(opts.intervalSec * 1000);
            }
            it.status = "running"; it.attempts++;
            writeBatchStatus(items, "running");
            std::string useProxy = it.proxy.empty() ? proxy : it.proxy;
            bool ok = false;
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
                ok = syncToServer(server, key, it.label, cookies, err, note,
                                  useProxy);
                it.msg = ok ? note + "（cookie 行直同步）" : err;
            } else {
                blog("… [" + std::to_string(i + 1) + "/" +
                     std::to_string(items.size()) + "] " + it.label + " " +
                     maskEmail(it.email) +
                     " 打开内置浏览器登录（验证码/Google 需在窗口人工完成）");
                int r = -1;
                if (opts.engine != "container")
                    r = batchOneWebView(server, key, it, opts.timeoutSec,
                                        useProxy);
                if (r < 0) {
                    if (opts.engine == "webview") {
                        it.msg = "无 WebView2 运行时/loader";
                    } else {
                        blog("… " + it.label + " 无内置浏览器，回退隔离容器");
                        ok = batchOneContainer(server, key, it.label, it.email,
                                               it.password, opts.timeoutSec,
                                               it.msg, useProxy);
                    }
                } else ok = r == 1;
            }
            it.status = ok ? "ok" : "fail";
            blog(std::string(ok ? "✓ " : "✗ ") + it.label + " " + it.msg);
            writeBatchStatus(items, "running");
        }
        if (!anyPending) break;
        bool allOk = true;
        for (auto& it : items) if (it.status != "ok") allOk = false;
        if (allOk) break;
        if (round < opts.retries)
            blog("… 本轮有失败，间隔后重试失败号");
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
    if (g_log) fclose(g_log);
    return failN > 125 ? 125 : failN;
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
// 白色卡片主题：浅灰底 + 白卡 + 蓝主按钮；原生控件，不嵌 webview。
static int S(int v) { return MulDiv(v, g_dpi, 96); }
static HFONT makeFont(int px, int weight) {
    return CreateFontW(-S(px), 0, 0, 0, weight, 0, 0, 0, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
        DEFAULT_PITCH, L"Microsoft YaHei UI");
}
// GUI 批量：选文件或粘贴剪贴板文本，另起本 exe --batch 队列进程。
// server/key/proxy 先存 config.json，命令行不带密钥；粘贴文本落临时文件
// 并传 --delete-input，批量进程读完即删，密码不进日志。
static void spawnBatch(const std::string& txtPath, bool deleteInput) {
    std::string server = normalizeServer(getText(g_server));
    std::string key = trimCopy(getText(g_key));
    std::string proxy = trimCopy(getText(g_proxy));
    if (server.empty() || key.empty()) {
        SetWindowTextW(g_status, u8w("批量上号要先填服务地址和 API Key。").c_str());
        return;
    }
    saveConfig(server, key, proxy);
    wchar_t exe[MAX_PATH];
    GetModuleFileNameW(nullptr, exe, MAX_PATH);
    std::wstring cmd = L"\"" + std::wstring(exe) + L"\" --batch \"" +
        u8w(txtPath) + L"\"" + (deleteInput ? L" --delete-input" : L"");
    STARTUPINFOW si{}; si.cb = sizeof(si);
    PROCESS_INFORMATION proc{};
    if (CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE,
                       CREATE_NEW_CONSOLE, nullptr, nullptr, &si, &proc)) {
        CloseHandle(proc.hProcess); CloseHandle(proc.hThread);
        SetWindowTextW(g_status, u8w("批量队列已启动：逐个开内置浏览器登录，"
            "进度看弹出的控制台窗口，失败会自动跳过并重试。").c_str());
    } else {
        SetWindowTextW(g_status, u8w("✗ 批量进程启动失败。").c_str());
    }
}
static void onBatchFile() {
    wchar_t path[MAX_PATH] = {};
    OPENFILENAMEW ofn{}; ofn.lStructSize = sizeof(ofn);
    ofn.hwndOwner = g_mainWnd;
    ofn.lpstrFilter = L"账号文本 (*.txt)\0*.txt\0所有文件\0*.*\0";
    ofn.lpstrFile = path; ofn.nMaxFile = MAX_PATH;
    ofn.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST;
    ofn.lpstrTitle = L"选择账号文本（一行一个：标签|邮箱|密码）";
    if (GetOpenFileNameW(&ofn)) spawnBatch(wu8(path), false);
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
    ensureDir(appDataDir());
    std::string tmp = appDataDir() + "\\batch-input.txt";
    FILE* f = _wfopen(u8w(tmp).c_str(), L"wb");
    if (!f) {
        SetWindowTextW(g_status, u8w("✗ 临时文件写失败。").c_str());
        return;
    }
    fwrite(text.c_str(), 1, text.size(), f); fclose(f);
    text.assign(text.size(), 0);
    spawnBatch(tmp, true);
}
static void drawButton(DRAWITEMSTRUCT* d) {
    HDC dc = d->hDC; RECT r = d->rcItem;
    bool primary = d->CtlID == 100;
    bool disabled = (d->itemState & ODS_DISABLED) != 0;
    bool pressed = (d->itemState & ODS_SELECTED) != 0;
    COLORREF fill, border, text;
    if (primary) {
        fill = disabled ? RGB(0xA0,0xC3,0xFF) : pressed ? RGB(0x33,0x7F,0xCC)
                                                  : RGB(0x40,0x9E,0xFF);
        border = fill; text = RGB(255,255,255);
    } else {
        fill = pressed ? RGB(0xE8,0xF3,0xFF) : RGB(255,255,255);
        border = RGB(0xC9,0xCD,0xD4);
        text = disabled ? RGB(0xC0,0xC4,0xCC)
             : d->CtlID == 103 ? RGB(0xF5,0x3F,0x3F) : RGB(0x1F,0x23,0x29);
    }
    HBRUSH br = CreateSolidBrush(fill);
    HPEN pen = CreatePen(PS_SOLID, 1, border);
    HGDIOBJ ob = SelectObject(dc, br), op = SelectObject(dc, pen);
    RoundRect(dc, r.left, r.top, r.right, r.bottom, S(14), S(14));
    SelectObject(dc, ob); SelectObject(dc, op);
    DeleteObject(br); DeleteObject(pen);
    wchar_t t[64]; GetWindowTextW(d->hwndItem, t, 64);
    SetBkMode(dc, TRANSPARENT); SetTextColor(dc, text);
    HFONT f = makeFont(primary ? 16 : 14, primary ? FW_SEMIBOLD : FW_NORMAL);
    HGDIOBJ of = SelectObject(dc, f);
    DrawTextW(dc, t, -1, &r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    SelectObject(dc, of); DeleteObject(f);
    if (d->itemState & ODS_FOCUS) {
        RECT fr = r; InflateRect(&fr, -S(4), -S(4));
        DrawFocusRect(dc, &fr);
    }
}
static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_ERASEBKGND: {
            HDC dc = (HDC)wp; RECT rc; GetClientRect(hwnd, &rc);
            HBRUSH bg = CreateSolidBrush(RGB(0xF2,0xF3,0xF5));
            FillRect(dc, &rc, bg); DeleteObject(bg);
            // 白色卡片
            RECT card = {S(14), S(14), rc.right - S(14), rc.bottom - S(14)};
            HBRUSH wb = CreateSolidBrush(RGB(255,255,255));
            HPEN pen = CreatePen(PS_SOLID, 1, RGB(0xE5,0xE6,0xEB));
            HGDIOBJ ob = SelectObject(dc, wb), op = SelectObject(dc, pen);
            RoundRect(dc, card.left, card.top, card.right, card.bottom,
                      S(18), S(18));
            SelectObject(dc, ob); SelectObject(dc, op);
            DeleteObject(wb); DeleteObject(pen);
            return 1;
        }
        case WM_CTLCOLORSTATIC: {
            HDC dc = (HDC)wp;
            SetBkColor(dc, RGB(255,255,255));
            int id = GetDlgCtrlID((HWND)lp);
            COLORREF c = (HWND)lp == g_status ? g_statusColor
                       : id == 201 ? RGB(0x1F,0x23,0x29)
                       : RGB(0x86,0x90,0x9C);
            SetTextColor(dc, c);
            static HBRUSH b = CreateSolidBrush(RGB(255,255,255));
            return (LRESULT)b;
        }
        case WM_CTLCOLOREDIT: {
            HDC dc = (HDC)wp;
            SetBkColor(dc, RGB(0xF7,0xF8,0xFA));
            SetTextColor(dc, RGB(0x1F,0x23,0x29));
            static HBRUSH b = CreateSolidBrush(RGB(0xF7,0xF8,0xFA));
            return (LRESULT)b;
        }
        case WM_DRAWITEM:
            drawButton((DRAWITEMSTRUCT*)lp);
            return TRUE;
        case WM_COMMAND: {
            int id = LOWORD(wp);
            if (id == 100 || id == IDOK) { if (g_state < 2) onButton(hwnd); }
            else if (id == 101) onTestConnection(hwnd);
            else if (id == 102) onOpenWorkbench();
            else if (id == 103) onCancel();
            else if (id == 105) onBatchFile();
            else if (id == 106) onBatchPaste();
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
            g_statusColor = u.rfind("✓", 0) == 0 ? RGB(0x00,0xB4,0x2A)
                          : u.rfind("✗", 0) == 0 ? RGB(0xF5,0x3F,0x3F)
                          : RGB(0x4E,0x59,0x69);
            SetWindowTextW(g_status, p->c_str());
            InvalidateRect(g_status, nullptr, TRUE);
            delete p;
            return 0;
        }
        case WM_TEST_DONE:
            EnableWindow(g_test, TRUE);
            SetWindowTextW(g_test, u8w("测试连接").c_str());
            return 0;
        case WM_SYNC_DONE: {
            std::wstring cur; int n = GetWindowTextLengthW(g_status);
            cur.resize(n + 1); GetWindowTextW(g_status, &cur[0], n + 1);
            std::string u = wu8(cur);
            g_statusColor = u.rfind("✓", 0) == 0 ? RGB(0x00,0xB4,0x2A)
                          : RGB(0xF5,0x3F,0x3F);
            InvalidateRect(g_status, nullptr, TRUE);
            if (g_useWebView || g_browserWnd) closeWebView();
            resetIdle("");
            return 0;
        }
        case WM_DESTROY:
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

int WINAPI WinMain(HINSTANCE hi, HINSTANCE, LPSTR, int show) {
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED); // WebView2 需要 STA
    WSADATA wsa; WSAStartup(MAKEWORD(2, 2), &wsa);
    {   // 命令行批量模式
        int argc = 0;
        LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
        Config cfg = loadConfig();
        std::string txt, server = cfg.server, key = cfg.key, proxy = cfg.proxy;
        BatchOpts opts; bool batch = false, statusOnly = false;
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
            else if (a == "--proxy") proxy = next();
        }
        if (opts.timeoutSec <= 0) opts.timeoutSec = 300;
        if (opts.intervalSec < 0) opts.intervalSec = 0;
        if (opts.retries < 0) opts.retries = 0;
        if (statusOnly) return printBatchStatus();
        if (batch) return runBatch(txt, normalizeServer(server), key, opts, proxy);
    }
    // DPI 自适应：高分屏不糊（动态加载，旧系统自动降级）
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
    wc.hIcon = LoadIcon(nullptr, IDI_APPLICATION);
    RegisterClassW(&wc);
    const int W = 480, H = 640;
    RECT wr = {0, 0, S(W), S(H)};
    DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
    AdjustWindowRect(&wr, style, FALSE);
    int ww = wr.right - wr.left, wh = wr.bottom - wr.top;
    int x = (GetSystemMetrics(SM_CXSCREEN) - ww) / 2;
    int y = (GetSystemMetrics(SM_CYSCREEN) - wh) / 2;
    HWND hwnd = CreateWindowExW(0, L"MuseLogin", u8w("Muse 账号登录器").c_str(),
        style, x, y, ww, wh, nullptr, nullptr, hi, nullptr);
    g_mainWnd = hwnd;
    HFONT font = makeFont(15, FW_NORMAL);
    HFONT small = makeFont(13, FW_NORMAL);
    HFONT titleFont = makeFont(23, FW_SEMIBOLD);
    const int X = 38, CW = W - 76; // 卡内左右边距 / 内容宽
    auto label = [&](const char* t, int yy, int id, HFONT f) {
        HWND h = CreateWindowExW(0, L"STATIC", u8w(t).c_str(),
            WS_CHILD | WS_VISIBLE, S(X), S(yy), S(CW), S(22),
            hwnd, (HMENU)(INT_PTR)id, hi, nullptr);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        return h;
    };
    auto edit = [&](const char* t, int yy, bool pwd, const char* cue,
                    int w = -1) {
        HWND h = CreateWindowExW(0, L"EDIT", u8w(t).c_str(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_BORDER | ES_AUTOHSCROLL |
            (pwd ? ES_PASSWORD : 0),
            S(X), S(yy), S(w < 0 ? CW : w), S(38), hwnd, nullptr, hi, nullptr);
        SendMessageW(h, WM_SETFONT, (WPARAM)font, TRUE);
        SendMessageW(h, EM_SETMARGINS, EC_LEFTMARGIN | EC_RIGHTMARGIN,
                     MAKELPARAM(S(10), S(10)));
        if (cue) SendMessageW(h, 0x1501 /*EM_SETCUEBANNER*/, TRUE,
                              (LPARAM)u8w(cue).c_str());
        return h;
    };
    auto button = [&](const char* t, int xx, int yy, int w, int h, int id) {
        HWND b = CreateWindowExW(0, L"BUTTON", u8w(t).c_str(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
            S(xx), S(yy), S(w), S(h), hwnd, (HMENU)(INT_PTR)id, hi, nullptr);
        SendMessageW(b, WM_SETFONT, (WPARAM)font, TRUE);
        return b;
    };
    Config cfg = loadConfig();
    label("Muse 账号登录器", 34, 201, titleFont);
    label("内置浏览器登录 muse.ai，自动同步到工作台账号池", 68, 202, small);
    label("服务地址", 108, 203, small);
    g_server = edit(cfg.server.c_str(), 132, false,
                    "http://127.0.0.1:18610 或你的域名");
    label("API Key（工作台管理密钥）", 186, 203, small);
    g_key = edit(cfg.key.c_str(), 210, true, "首次运行控制台打印的管理密钥",
                 CW - 76);
    g_show = button("显示", X + CW - 68, 210, 68, 38, 104);
    label("账号标签（留空自动生成，同标签覆盖更新）", 264, 203, small);
    g_label = edit("", 288, false, "如 muse-01");
    label("代理地址（可选，新账号同步后自动绑定）", 342, 203, small);
    g_proxy = edit(cfg.proxy.c_str(), 366, false,
                   "socks5://用户:密码@主机:端口");
    g_btn = button("登录并同步", X, 424, CW, 48, 100);
    int bw = (CW - 16) / 3;
    g_test = button("测试连接", X, 484, bw, 38, 101);
    g_open = button("打开工作台", X + bw + 8, 484, bw, 38, 102);
    g_cancel = button("取消登录", X + (bw + 8) * 2, 484, bw, 38, 103);
    EnableWindow(g_cancel, FALSE);
    int hw = (CW - 8) / 2;
    g_batchFile = button("批量文件上号", X, 532, hw, 38, 105);
    g_batchPaste = button("粘贴批量上号", X + hw + 8, 532, hw, 38, 106);
    g_status = CreateWindowExW(0, L"STATIC",
        u8w("填好点「登录并同步」；配置会保存在 exe 同目录 config.json。").c_str(),
        WS_CHILD | WS_VISIBLE | SS_LEFT,
        S(X), S(580), S(CW), S(42), hwnd, nullptr, hi, nullptr);
    SendMessageW(g_status, WM_SETFONT, (WPARAM)small, TRUE);
    ShowWindow(hwnd, show);
    UpdateWindow(hwnd);
    MSG m;
    while (GetMessageW(&m, nullptr, 0, 0)) {
        if (!IsDialogMessageW(hwnd, &m)) { TranslateMessage(&m); DispatchMessageW(&m); }
    }
    return 0;
}
