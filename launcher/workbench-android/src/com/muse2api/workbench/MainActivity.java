package com.muse2api.workbench;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Environment;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.muse2api.workbench.local.LocalServer;
import com.muse2api.workbench.local.LoginActivity;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.util.regex.Pattern;

/**
 * Muse2API 工作台安卓壳：两种模式，记住上次选择。
 *
 * 本地模式（不连服务器）：手机内跑本地服务（只绑 127.0.0.1），
 * 账号 cookie/画布/聊天/媒体存 App 私有目录，聊天生图生视频经
 * 协议内核直连 muse.ai；WebView 打开本机地址，免密进工作台。
 * 连接服务器：填服务器地址，WebView 全屏连服务器工作台（原行为不变）。
 * 记住登录：Cookie 持久化（CookieManager.flush）+ DOM Storage 开，
 * 工作台「记住密码 30 天」的登录态关 App 再开还在；服务器地址与
 * 模式存 SharedPreferences。切换模式走顶栏菜单。
 * 画布上传图片走系统文件选择器，下载走 DownloadManager（带登录 Cookie）。
 */
public class MainActivity extends Activity {
    private static final int BG = Color.rgb(0x0D, 0x11, 0x1C);
    private static final int CARD = Color.rgb(0x16, 0x1D, 0x2E);
    private static final int TEXT = Color.rgb(0xE6, 0xEA, 0xF2);
    private static final int MUTED = Color.rgb(0x93, 0xA1, 0xB8);
    private static final int ACCENT = Color.rgb(0xF5, 0xB7, 0x31);
    private static final int BTN = Color.rgb(0x1E, 0x27, 0x3D);
    private static final int REQ_FILE = 42;

    private SharedPreferences prefs;
    private FrameLayout root;
    private LinearLayout setupView;
    private LinearLayout webWrap;
    private WebView web;
    private ProgressBar progress;
    private TextView titleView;
    private TextView statusView;
    private EditText serverInput;
    private Button connectBtn;
    private String server = "";
    private String mode = "";  // "local" / "server" / ""（未选）
    private String currentBase = "";  // 当前 WebView 打开的基址
    private static LocalServer localServer;  // 进程内单例，生成任务不随界面销毁
    private ValueCallback<Uri[]> fileCallback;
    private long lastBackAt = 0;

    // ---------------------------------------------------------------- 工具
    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    private GradientDrawable rounded(int color, int radiusDp) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(dp(radiusDp));
        return g;
    }

    private TextView text(String s, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private Button button(String s, boolean primary) {
        Button b = new Button(this);
        b.setText(s);
        b.setTextSize(15);
        b.setTextColor(primary ? Color.rgb(0x1A, 0x14, 0x02) : TEXT);
        b.setBackground(rounded(primary ? ACCENT : BTN, 10));
        b.setAllCaps(false);
        b.setPadding(dp(16), dp(10), dp(16), dp(10));
        return b;
    }

    private String versionName() {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            return pi.versionName;
        } catch (Exception e) {
            return "";
        }
    }

    /**
     * 地址归一：没写协议补 http://；局域网 IP/主机名没写端口补 :18610
     * （192.168.1.5 → http://192.168.1.5:18610）；域名不补（走反代 80/443）。
     */
    static String normalizeServer(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) return "";
        if (!s.contains("://")) s = "http://" + s;
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        try {
            URL u = new URL(s);
            if (u.getPort() < 0 && "http".equals(u.getProtocol())) {
                String host = u.getHost();
                boolean lan = Pattern.matches("\\d+\\.\\d+\\.\\d+\\.\\d+", host)
                        || "localhost".equals(host) || !host.contains(".");
                if (lan) s = s + ":18610";
            }
        } catch (Exception ignored) {
            // 格式不对交给连接测试报错
        }
        return s;
    }

    // ---------------------------------------------------------------- 界面
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = getSharedPreferences("workbench", MODE_PRIVATE);
        server = prefs.getString("server", "");
        mode = prefs.getString("mode", "");
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        root.addView(buildSetup());
        root.addView(buildWebWrap());
        setContentView(root);
        if ("local".equals(mode)) {
            openLocal();  // 记住上次模式：本地直达
        } else if (!server.isEmpty()) {
            openWorkbench(server);  // 记住的服务器直达，登录态靠持久 Cookie
        } else {
            showSetup("");
        }
    }

    private View buildSetup() {
        ScrollView scroll = new ScrollView(this);
        setupView = new LinearLayout(this);
        setupView.setOrientation(LinearLayout.VERTICAL);
        setupView.setPadding(dp(28), dp(56), dp(28), dp(28));
        scroll.addView(setupView);

        TextView star = text("✦", 44, ACCENT, true);
        star.setGravity(Gravity.CENTER);
        setupView.addView(star);
        TextView title = text("Muse2API 工作台", 26, TEXT, true);
        title.setGravity(Gravity.CENTER);
        title.setPadding(0, dp(8), 0, dp(4));
        setupView.addView(title);
        TextView sub = text("手机上随时看额度、管账号、跑画布：本地模式不连服务器，"
                + "或连接你部署的工作台",
                14, MUTED, false);
        sub.setGravity(Gravity.CENTER);
        sub.setPadding(0, 0, 0, dp(28));
        setupView.addView(sub);

        // 入口一：本地模式（手机内跑服务，账号 cookie 只存本机）
        LinearLayout localCard = new LinearLayout(this);
        localCard.setOrientation(LinearLayout.VERTICAL);
        localCard.setBackground(rounded(CARD, 16));
        localCard.setPadding(dp(20), dp(20), dp(20), dp(20));
        setupView.addView(localCard);
        localCard.addView(text("本地模式（不连服务器）", 17, TEXT, true));
        TextView localHint = text("账号、画布、聊天、媒体全存手机本地，"
                + "聊天/生图/生视频直连 muse.ai。顶栏菜单可上号、切模式。",
                12, MUTED, false);
        localHint.setPadding(0, dp(8), 0, dp(14));
        localCard.addView(localHint);
        Button localBtn = button("进入本地模式", true);
        localBtn.setOnClickListener(v -> openLocal());
        localCard.addView(localBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView orText = text("或", 13, MUTED, false);
        orText.setGravity(Gravity.CENTER);
        orText.setPadding(0, dp(16), 0, dp(16));
        setupView.addView(orText);

        // 入口二：连接服务器（原行为）
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(rounded(CARD, 16));
        card.setPadding(dp(20), dp(20), dp(20), dp(20));
        setupView.addView(card);

        card.addView(text("连接服务器", 17, TEXT, true));
        TextView addrLabel = text("服务器地址", 14, MUTED, false);
        addrLabel.setPadding(0, dp(10), 0, 0);
        card.addView(addrLabel);
        serverInput = new EditText(this);
        serverInput.setHint("192.168.1.5 或 https://你的域名");
        serverInput.setHintTextColor(Color.rgb(0x5B, 0x6B, 0x84));
        serverInput.setTextColor(TEXT);
        serverInput.setTextSize(16);
        serverInput.setSingleLine(true);
        serverInput.setInputType(InputType.TYPE_TEXT_VARIATION_URI
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        serverInput.setBackground(rounded(BG, 10));
        serverInput.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ip.topMargin = dp(8);
        card.addView(serverInput, ip);

        TextView hint = text("局域网填电脑/服务器 IP 即可（自动补 :18610）；"
                + "公网填域名（建议 HTTPS 反代）。地址和登录态都会记住。",
                12, MUTED, false);
        hint.setPadding(0, dp(10), 0, dp(16));
        card.addView(hint);

        connectBtn = button("连接工作台", true);
        connectBtn.setOnClickListener(v -> testAndConnect());
        card.addView(connectBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        statusView = text("", 13, MUTED, false);
        statusView.setPadding(0, dp(14), 0, 0);
        card.addView(statusView);

        TextView ver = text("v" + versionName() + " · 非官方社区工具，与 Meta / Muse 官方无关",
                12, MUTED, false);
        ver.setGravity(Gravity.CENTER);
        ver.setPadding(0, dp(24), 0, 0);
        setupView.addView(ver);
        return scroll;
    }

    private View buildWebWrap() {
        webWrap = new LinearLayout(this);
        webWrap.setOrientation(LinearLayout.VERTICAL);
        webWrap.setVisibility(View.GONE);

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.rgb(0x13, 0x18, 0x28));
        bar.setPadding(dp(14), dp(6), dp(8), dp(6));
        titleView = text("工作台", 15, TEXT, true);
        titleView.setSingleLine(true);
        bar.addView(titleView, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button refresh = button("刷新", false);
        refresh.setTextSize(13);
        refresh.setOnClickListener(v -> { if (web != null) web.reload(); });
        bar.addView(refresh);
        Button menu = button("⋮", false);
        menu.setTextSize(16);
        menu.setOnClickListener(this::showMenu);
        LinearLayout.LayoutParams mp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        mp.leftMargin = dp(8);
        bar.addView(menu, mp);
        webWrap.addView(bar);

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(View.GONE);
        webWrap.addView(progress, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3)));

        web = new WebView(this);
        web.setBackgroundColor(BG);
        setupWebView();
        webWrap.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        return webWrap;
    }

    private void showMenu(View anchor) {
        PopupMenu m = new PopupMenu(this, anchor);
        boolean local = "local".equals(mode);
        if (local) {
            m.getMenu().add(0, 11, 0, "本地上号（登录 muse.ai 入池）");
            m.getMenu().add(0, 12, 1, "账号池（粘贴 cookie / 导入 JSON）");
            m.getMenu().add(0, 13, 2, "切换到连接服务器");
            m.getMenu().add(0, 3, 3, "清除缓存");
            m.getMenu().add(0, 5, 4, "关于 v" + versionName());
        } else {
            m.getMenu().add(0, 14, 0, "切换到本地模式（不连服务器）");
            m.getMenu().add(0, 1, 1, "换服务器");
            m.getMenu().add(0, 2, 2, "在浏览器打开");
            m.getMenu().add(0, 3, 3, "清除缓存（保留登录）");
            m.getMenu().add(0, 4, 4, "退出登录并清除数据");
            m.getMenu().add(0, 5, 5, "关于 v" + versionName());
        }
        m.setOnMenuItemClickListener(item -> {
            switch (item.getItemId()) {
                case 11:
                    startActivity(new Intent(this, LoginActivity.class));
                    break;
                case 12:
                    if (!currentBase.isEmpty()) {
                        web.loadUrl(currentBase + "/#/accounts");
                    }
                    break;
                case 13:
                    // 明确切走：清模式记忆，杀 App 重开停在选择页不回本地
                    mode = "";
                    prefs.edit().remove("mode").apply();
                    showSetup(server);
                    break;
                case 14:
                    openLocal();
                    break;
                case 1:
                    showSetup(server);
                    break;
                case 2:
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(server)));
                    break;
                case 3:
                    web.clearCache(true);
                    web.reload();
                    Toast.makeText(this, "缓存已清除", Toast.LENGTH_SHORT).show();
                    break;
                case 4:
                    new AlertDialog.Builder(this)
                            .setTitle("退出登录？")
                            .setMessage("会清掉本机保存的登录态和服务器地址，下次打开要重新填地址、输管理密码。")
                            .setPositiveButton("清除", (d, w) -> {
                                CookieManager.getInstance().removeAllCookies(null);
                                CookieManager.getInstance().flush();
                                web.clearCache(true);
                                web.clearHistory();
                                prefs.edit().remove("server")
                                        .remove("mode").apply();
                                server = "";
                                mode = "";
                                showSetup("");
                            })
                            .setNegativeButton("取消", null)
                            .show();
                    break;
                case 5:
                    new AlertDialog.Builder(this)
                            .setTitle("Muse2API 工作台 v" + versionName())
                            .setMessage(("local".equals(mode)
                                    ? "本地模式：" + currentBase
                                    + "（只绑本机回环，数据存手机本地）"
                                    : "服务器：" + server) + "\n\n"
                                    + "把 Muse 账号变成你自己的 OpenAI 兼容 API，"
                                    + "工作台管账号池、额度、画布和任务。\n"
                                    + "非官方社区工具，与 Meta / Muse 官方无关。")
                            .setPositiveButton("好", null)
                            .show();
                    break;
            }
            return true;
        });
        m.show();
    }

    private void showSetup(String prefill) {
        webWrap.setVisibility(View.GONE);
        ((View) setupView.getParent()).setVisibility(View.VISIBLE);
        if (!prefill.isEmpty()) serverInput.setText(prefill);
        statusView.setText("");
        connectBtn.setEnabled(true);
        connectBtn.setText("连接工作台");
    }

    private void openWorkbench(String addr) {
        server = addr;
        mode = "server";
        currentBase = addr;
        prefs.edit().putString("mode", "server").apply();
        ((View) setupView.getParent()).setVisibility(View.GONE);
        webWrap.setVisibility(View.VISIBLE);
        try {
            titleView.setText("工作台 · " + new URL(addr).getHost());
        } catch (Exception e) {
            titleView.setText("工作台");
        }
        web.loadUrl(addr + "/");
    }

    /** 本地模式：启动手机内服务（只绑 127.0.0.1）后 WebView 打开本机地址。 */
    private void openLocal() {
        mode = "local";
        prefs.edit().putString("mode", "local").apply();
        ((View) setupView.getParent()).setVisibility(View.GONE);
        webWrap.setVisibility(View.VISIBLE);
        titleView.setText("工作台 · 本地模式");
        new Thread(() -> {
            try {
                if (localServer == null) {
                    localServer = new LocalServer(this, versionName());
                }
                int port = localServer.start();
                String base = localServer.baseUrl();
                runOnUiThread(() -> {
                    currentBase = base;
                    titleView.setText("工作台 · 本地模式（127.0.0.1:"
                            + port + "）");
                    web.loadUrl(base + "/");
                });
            } catch (Exception e) {
                runOnUiThread(() -> new AlertDialog.Builder(this)
                        .setTitle("本地服务启动失败")
                        .setMessage("手机内服务没起来（" + e.getMessage()
                                + "）。重试，或切换到连接服务器。")
                        .setPositiveButton("重试", (d, w) -> openLocal())
                        .setNegativeButton("连接服务器",
                                (d, w) -> showSetup(server))
                        .show());
            }
        }).start();
    }

    // ---------------------------------------------------------------- 连接
    private void testAndConnect() {
        final String addr = normalizeServer(serverInput.getText().toString());
        if (addr.isEmpty()) {
            statusView.setText("先填服务器地址。");
            return;
        }
        serverInput.setText(addr);
        connectBtn.setEnabled(false);
        connectBtn.setText("正在连接…");
        statusView.setText("正在测试 " + addr + " …");
        new Thread(() -> {
            String err = probe(addr);
            runOnUiThread(() -> {
                connectBtn.setEnabled(true);
                connectBtn.setText("连接工作台");
                if (err == null) {
                    prefs.edit().putString("server", addr).apply();
                    openWorkbench(addr);
                } else {
                    statusView.setText(err);
                }
            });
        }).start();
    }

    /** 探活 /api/health：null=通且是工作台，否则返回人话错误。 */
    private String probe(String addr) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(addr + "/api/health").openConnection();
            c.setConnectTimeout(6000);
            c.setReadTimeout(6000);
            c.setRequestProperty("User-Agent", "muse2api-workbench-android");
            int code = c.getResponseCode();
            if (code != 200) {
                return "服务器通了但返回 HTTP " + code
                        + "。确认地址是工作台地址（端口 18610），不是别的服务。";
            }
            StringBuilder body = new StringBuilder();
            try (BufferedReader r = new BufferedReader(
                    new InputStreamReader(c.getInputStream(), "UTF-8"))) {
                String line;
                while ((line = r.readLine()) != null) body.append(line);
            }
            if (!body.toString().contains("\"shell\"")) {
                return "这个地址有服务在跑，但不是 Muse2API 工作台。检查 IP 和端口。";
            }
            return null;
        } catch (UnknownHostException e) {
            return "找不到这个地址（域名/IP 写错，或手机不在同一网络）。";
        } catch (SocketTimeoutException e) {
            return "连接超时。确认服务器开着、工作台服务在跑，手机和服务器网络互通"
                    + "（局域网要连同一 Wi-Fi，公网要开端口/反代）。";
        } catch (Exception e) {
            return "连不上：" + e.getMessage()
                    + "。检查地址格式、端口和网络后重试。";
        } finally {
            if (c != null) c.disconnect();
        }
    }

    // ---------------------------------------------------------------- WebView
    private void setupWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);       // 记住登录/画布本地状态
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        // https 域名页里加载 http 媒体（局域网图片）不拦截
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " Muse2APIWorkbench/"
                + versionName());
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(web, true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri uri = req.getUrl();
                String scheme = uri.getScheme();
                if ("http".equals(scheme) || "https".equals(scheme)) {
                    String host = uri.getHost();
                    try {
                        String base = currentBase.isEmpty()
                                ? server : currentBase;
                        if (host != null && !base.isEmpty()
                                && host.equals(new URL(base).getHost())) {
                            return false;  // 工作台内跳转留在 App 里
                        }
                    } catch (Exception ignored) {
                    }
                }
                // 外链（GitHub、muse.ai 等）交系统浏览器/App
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                progress.setVisibility(View.GONE);
                CookieManager.getInstance().flush();  // 登录态落盘
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest req,
                                        WebResourceError err) {
                if (!req.isForMainFrame()) return;
                progress.setVisibility(View.GONE);
                if ("local".equals(mode)) {
                    new AlertDialog.Builder(MainActivity.this)
                            .setTitle("本地服务没响应")
                            .setMessage("打开 " + currentBase + " 失败（"
                                    + err.getDescription() + "）。\n"
                                    + "点重试会重启手机内服务。")
                            .setPositiveButton("重试", (d, w) -> openLocal())
                            .setNegativeButton("连接服务器",
                                    (d, w) -> showSetup(server))
                            .show();
                    return;
                }
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("连不上工作台")
                        .setMessage("打开 " + server + " 失败（"
                                + err.getDescription() + "）。\n"
                                + "确认服务器开着、手机网络互通后重试，或换个地址。")
                        .setPositiveButton("重试", (d, w) -> web.reload())
                        .setNegativeButton("换服务器", (d, w) -> showSetup(server))
                        .show();
            }

            @Override
            public void onReceivedSslError(WebView v, SslErrorHandler handler,
                                           SslError error) {
                // 自签证书的家用服务器常见：让用户自己决定，不静默放行
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("证书不受信任")
                        .setMessage("服务器 HTTPS 证书校验没过（自签证书会这样）。"
                                + "确认这是你自己的服务器再继续。")
                        .setPositiveButton("继续打开", (d, w) -> handler.proceed())
                        .setNegativeButton("取消", (d, w) -> handler.cancel())
                        .setOnCancelListener(d -> handler.cancel())
                        .show();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView v, int p) {
                progress.setVisibility(p >= 100 ? View.GONE : View.VISIBLE);
                progress.setProgress(p);
            }

            @Override
            public boolean onShowFileChooser(WebView v,
                                             ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent intent = params.createIntent();
                try {
                    startActivityForResult(intent, REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    Toast.makeText(MainActivity.this,
                            "没有可用的文件选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }

            @Override
            public boolean onJsAlert(WebView v, String url, String message,
                                     JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("好", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView v, String url, String message,
                                       JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("确定", (d, w) -> result.confirm())
                        .setNegativeButton("取消", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView v, String url, String message,
                                      String def, JsPromptResult result) {
                EditText input = new EditText(MainActivity.this);
                input.setText(def);
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setView(input)
                        .setPositiveButton("确定",
                                (d, w) -> result.confirm(input.getText().toString()))
                        .setNegativeButton("取消", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }
        });

        web.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String ua, String disposition,
                                        String mime, long len) {
                try {
                    DownloadManager.Request req =
                            new DownloadManager.Request(Uri.parse(url));
                    String cookie = CookieManager.getInstance().getCookie(url);
                    if (cookie != null) req.addRequestHeader("Cookie", cookie);
                    req.addRequestHeader("User-Agent", ua);
                    req.setMimeType(mime);
                    req.setNotificationVisibility(
                            DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    req.setDestinationInExternalPublicDir(
                            Environment.DIRECTORY_DOWNLOADS,
                            URLUtil.guessFileName(url, disposition, mime));
                    DownloadManager dm = (DownloadManager)
                            getSystemService(Context.DOWNLOAD_SERVICE);
                    dm.enqueue(req);
                    Toast.makeText(MainActivity.this,
                            "已开始下载，看通知栏进度", Toast.LENGTH_SHORT).show();
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this,
                            "下载失败：" + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_FILE || fileCallback == null) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int n = data.getClipData().getItemCount();
                result = new Uri[n];
                for (int i = 0; i < n; i++) {
                    result[i] = data.getClipData().getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }
        fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    @Override
    public void onBackPressed() {
        if (webWrap.getVisibility() == View.VISIBLE && web.canGoBack()) {
            web.goBack();
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastBackAt < 2000) {
            super.onBackPressed();
        } else {
            lastBackAt = now;
            Toast.makeText(this, "再按一次返回退出", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
        if (web != null) web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
