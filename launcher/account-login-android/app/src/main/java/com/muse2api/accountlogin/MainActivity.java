package com.muse2api.accountlogin;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewFeature;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Executor;

/**
 * Muse 账号登录器（安卓版）：单 Activity 原生界面，暗色深灰+橙（与工作台一致）。
 * 流程与 exe 版一致：WebView 登录 muse.ai -> CookieManager 取 cookie（含 HttpOnly）
 * -> 检测到 hatch_sess 自动同步服务器账号池（同标签覆盖、PATCH 绑代理）。
 *
 * 隔离：安卓 WebView 无每号独立存储的公开 API（exe 版靠独立 userDataFolder），
 * 这里每号登录前清全部 cookie / WebStorage / 缓存 / 历史，效果是每号全新登录、
 * 不串号；代价是手机上不保留各号登录态（同步到服务器后本就不需要保留）。
 *
 * 代理防风控：每号独立代理（批量行第 4 段，缺省用全局），登录前先测代理连通，
 * 经 ProxyController 把 WebView 流量切到该代理；带账密的上游走本地回环桥转发
 * （ProxyController 规则带不了账密）。代理不通或设备不支持设代理时跳过该号，
 * 绝不直连登录泄漏真实 IP。同步请求始终直连服务器，代理只绑到服务器账号。
 */
public class MainActivity extends Activity {

    private static final int BG = Color.parseColor("#16171C");
    private static final int CARD = Color.parseColor("#23242A");
    private static final int BORDER = Color.parseColor("#34363F");
    private static final int ACCENT = Color.parseColor("#F5A623");
    private static final int TEXT = Color.parseColor("#ECEEF2");
    private static final int MUTED = Color.parseColor("#9AA0AD");
    private static final int DANGER = Color.parseColor("#F56C6C");

    private static final String LOGIN_URL = "https://muse.ai";
    private static final int REQ_IMPORT_FILE = 42;
    private static final int BATCH_TIMEOUT_SEC = 300;   // 同 exe 版 --timeout 默认
    private static final int BATCH_INTERVAL_SEC = 8;    // 同 exe 版 --interval 默认
    private static final int PROXY_TEST_TIMEOUT_MS = 8_000;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Executor mainExecutor = r -> handler.post(r);

    private EditText serverInput, keyInput, labelInput, proxyInput, batchInput;
    private CheckBox showKeyBox;
    private Button testBtn, loginBtn, syncNowBtn, batchBtn, importBtn,
            proxyTestBtn, skipBtn, cancelBtn;
    private TextView statusView, logView;
    private ScrollView logScroll;
    private LinearLayout webContainer;
    private WebView webView;

    // 会话状态
    private enum Mode { IDLE, SINGLE, BATCH }
    private Mode mode = Mode.IDLE;
    private int runToken = 0;              // 取消/跳号时递增，作废旧回调
    private boolean sessionActive = false; // 正在登录/同步一个号
    private boolean syncing = false;
    private String curLabel = "", curEmail = "", curPassword = "";
    private ProxySpec curProxy;            // 当前号代理，null=直连
    private LocalProxyBridge curBridge;    // 带账密代理的本地桥
    private long deadlineMs = 0;
    private int fillTries = 0;
    private boolean pageLoaded = false;
    private String lastSess = "";
    private int sessStable = 0;

    // 批量队列
    private List<BatchParser.Item> batchItems = new ArrayList<>();
    private int batchIndex = 0;
    private int batchRound = 0;            // 0 首轮，1 失败重试轮（同 exe --retries 1）
    private BatchParser.Item curItem;

    private final Runnable pollRunnable = new Runnable() {
        @Override public void run() {
            if (!sessionActive || syncing) return;
            if (deadlineMs > 0 && System.currentTimeMillis() > deadlineMs) {
                finishSession(false, "超时未检测到登录（" + BATCH_TIMEOUT_SEC
                        + " 秒内未出现 hatch_sess，可能卡在验证码/Google 登录）");
                return;
            }
            if (!curEmail.isEmpty() && pageLoaded && fillTries < 8) autofill();
            Map<String, String> cookies = collectCookies();
            String sess = cookies.getOrDefault("hatch_sess", "");
            if (!sess.isEmpty()) {
                if (sess.equals(lastSess)) {
                    sessStable++;
                } else {
                    lastSess = sess;
                    sessStable = 1;
                }
                // 连续两轮同值才同步，避免登录中途 cookie 轮换抓到半截
                if (sessStable >= 2) {
                    doSync(cookies);
                    return;
                }
            } else {
                lastSess = "";
                sessStable = 0;
            }
            handler.postDelayed(this, 2_500);
        }
    };

    // ------------------------------------------------------------ 界面
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        buildUi();
        loadConfig();
        log("就绪。填服务地址与 API Key，单号点「登录并同步」，多号粘贴/导入文本批量上号。");
        log("手机与服务器需同网段（服务地址填服务器局域网 IP，如 http://192.168.1.10:18610）"
                + "或公网可达；127.0.0.1 指手机自己。");
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    private GradientDrawable rounded(int fill, int stroke) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(dp(10));
        if (stroke != 0) d.setStroke(dp(1), stroke);
        return d;
    }

    private TextView makeLabel(String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(MUTED);
        t.setTextSize(13);
        t.setPadding(0, dp(10), 0, dp(4));
        return t;
    }

    private EditText makeInput(String hint, boolean password, boolean multiline) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setHintTextColor(Color.parseColor("#555866"));
        e.setTextColor(TEXT);
        e.setTextSize(15);
        e.setBackground(rounded(CARD, BORDER));
        e.setPadding(dp(12), dp(10), dp(12), dp(10));
        int type = InputType.TYPE_CLASS_TEXT;
        if (password) type |= InputType.TYPE_TEXT_VARIATION_PASSWORD;
        if (multiline) type |= InputType.TYPE_TEXT_FLAG_MULTI_LINE;
        e.setInputType(type);
        if (multiline) {
            e.setMinLines(4);
            e.setGravity(Gravity.TOP | Gravity.START);
        } else {
            e.setSingleLine(true);
        }
        return e;
    }

    private Button makeButton(String text, boolean primary) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(14);
        b.setAllCaps(false);
        b.setTextColor(primary ? Color.parseColor("#16171C") : TEXT);
        b.setBackground(rounded(primary ? ACCENT : CARD, primary ? 0 : BORDER));
        b.setPadding(dp(8), dp(8), dp(8), dp(8));
        return b;
    }

    private LinearLayout row(Button... buttons) {
        LinearLayout r = new LinearLayout(this);
        r.setOrientation(LinearLayout.HORIZONTAL);
        r.setPadding(0, dp(8), 0, 0);
        for (int i = 0; i < buttons.length; i++) {
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            if (i > 0) lp.leftMargin = dp(8);
            r.addView(buttons[i], lp);
        }
        return r;
    }

    private void buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        root.setPadding(dp(14), dp(12), dp(14), dp(12));

        TextView title = new TextView(this);
        title.setText("Muse 账号登录器");
        title.setTextColor(TEXT);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title);
        TextView subtitle = new TextView(this);
        subtitle.setText("WebView 登录 muse.ai · 抓 cookie 同步服务器账号池 · 每号独立代理防风控");
        subtitle.setTextColor(MUTED);
        subtitle.setTextSize(12);
        root.addView(subtitle);

        // 表单区（可滚动）
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.addView(makeLabel("服务地址"));
        serverInput = makeInput("http://192.168.1.10:18610", false, false);
        form.addView(serverInput);
        form.addView(makeLabel("API Key（工作台管理密钥）"));
        keyInput = makeInput("管理密钥", true, false);
        form.addView(keyInput);
        showKeyBox = new CheckBox(this);
        showKeyBox.setText("显示 API Key");
        showKeyBox.setTextColor(MUTED);
        showKeyBox.setTextSize(13);
        showKeyBox.setOnCheckedChangeListener((v, checked) -> keyInput.setInputType(
                InputType.TYPE_CLASS_TEXT | (checked
                        ? InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
                        : InputType.TYPE_TEXT_VARIATION_PASSWORD)));
        form.addView(showKeyBox);
        form.addView(makeLabel("账号标签（单号用，留空自动生成；同标签覆盖更新）"));
        labelInput = makeInput("muse-01", false, false);
        form.addView(labelInput);
        form.addView(makeLabel("代理（全局缺省，批量行可逐号覆盖；留空直连）"));
        proxyInput = makeInput("socks5://用户:密码@主机:端口 或 http://主机:端口", false, false);
        form.addView(proxyInput);

        testBtn = makeButton("测试连接", false);
        proxyTestBtn = makeButton("测试代理", false);
        loginBtn = makeButton("登录并同步", true);
        form.addView(row(testBtn, proxyTestBtn, loginBtn));

        form.addView(makeLabel("批量文本（一行一个：标签|邮箱|密码|代理，代理可空；"
                + "或 邮箱|密码；cookie 行：标签|hatch_sess=...）"));
        batchInput = makeInput("muse-01|name1@example.com|password1|socks5://用户:密码@主机:端口\n"
                + "muse-02|name2@example.com|password2|", false, true);
        form.addView(batchInput);
        batchBtn = makeButton("粘贴批量上号", true);
        importBtn = makeButton("导入文件批量", false);
        form.addView(row(batchBtn, importBtn));

        syncNowBtn = makeButton("登录完成，同步", true);
        skipBtn = makeButton("跳过此号", false);
        cancelBtn = makeButton("取消", false);
        form.addView(row(syncNowBtn, skipBtn, cancelBtn));

        statusView = new TextView(this);
        statusView.setTextColor(ACCENT);
        statusView.setTextSize(14);
        statusView.setPadding(0, dp(12), 0, 0);
        form.addView(statusView);

        ScrollView formScroll = new ScrollView(this);
        formScroll.addView(form);
        root.addView(formScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // WebView 区（登录时显示）
        webContainer = new LinearLayout(this);
        webContainer.setOrientation(LinearLayout.VERTICAL);
        webContainer.setBackground(rounded(CARD, BORDER));
        webContainer.setPadding(dp(2), dp(2), dp(2), dp(2));
        webContainer.setVisibility(View.GONE);
        webView = new WebView(this);
        setupWebView(webView);
        webContainer.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        LinearLayout.LayoutParams webLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 2f);
        webLp.topMargin = dp(10);
        root.addView(webContainer, webLp);

        // 日志区
        logView = new TextView(this);
        logView.setTextColor(Color.parseColor("#B6BAC4"));
        logView.setTextSize(12);
        logView.setTypeface(Typeface.MONOSPACE);
        logView.setPadding(dp(10), dp(8), dp(10), dp(8));
        logScroll = new ScrollView(this);
        logScroll.setBackground(rounded(Color.parseColor("#1C1D23"), BORDER));
        logScroll.addView(logView);
        LinearLayout.LayoutParams logLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(150));
        logLp.topMargin = dp(10);
        root.addView(logScroll, logLp);

        setContentView(root);

        testBtn.setOnClickListener(v -> onTestConnection());
        proxyTestBtn.setOnClickListener(v -> onTestProxy());
        loginBtn.setOnClickListener(v -> onSingleLogin());
        syncNowBtn.setOnClickListener(v -> onSyncNow());
        batchBtn.setOnClickListener(v -> {
            String text = batchInput.getText().toString();
            batchInput.setText(""); // 含密码，解析前先清屏
            startBatch(text);
        });
        importBtn.setOnClickListener(v -> {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("text/*");
            startActivityForResult(intent, REQ_IMPORT_FILE);
        });
        skipBtn.setOnClickListener(v -> {
            if (mode == Mode.BATCH && sessionActive && curItem != null) {
                curItem.skipped = true;
                runToken++;
                finishSession(false, "已人工跳过");
            }
        });
        cancelBtn.setOnClickListener(v -> onCancel());
        refreshButtons();
    }

    private void setupWebView(WebView wv) {
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        // 去掉 "; wv" 标记，减少被站点按内嵌 WebView 拦截的概率
        String ua = s.getUserAgentString();
        if (ua != null) s.setUserAgentString(ua.replace("; wv", ""));
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, true);

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                pageLoaded = true;
                if (view == webView && !curEmail.isEmpty() && fillTries < 8) autofill();
            }

            @Override
            public void onReceivedHttpAuthRequest(WebView view, HttpAuthHandler handler,
                                                  String host, String realm) {
                // HTTP 代理账密挑战（无桥直连上游时）；其余不自动填
                if (curProxy != null && curProxy.hasAuth()
                        && host != null && host.equals(curProxy.host)) {
                    handler.proceed(curProxy.user, curProxy.pass);
                } else {
                    handler.cancel();
                }
            }
        });
        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog,
                                          boolean isUserGesture, Message resultMsg) {
                // OAuth 等弹窗：同 CookieManager / 同代理的对话框 WebView
                WebView popup = new WebView(MainActivity.this);
                setupWebView(popup);
                AlertDialog dialog = new AlertDialog.Builder(MainActivity.this)
                        .setView(popup)
                        .setNegativeButton("关闭", (d, w) -> popup.destroy())
                        .create();
                popup.setWebChromeClient(new WebChromeClient() {
                    @Override public void onCloseWindow(WebView window) {
                        dialog.dismiss();
                        window.destroy();
                    }
                });
                dialog.show();
                WebView.WebViewTransport transport =
                        (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(popup);
                resultMsg.sendToTarget();
                return true;
            }
        });
    }

    private void refreshButtons() {
        boolean busy = mode != Mode.IDLE;
        testBtn.setEnabled(!busy);
        proxyTestBtn.setEnabled(!busy);
        loginBtn.setEnabled(!busy);
        batchBtn.setEnabled(!busy);
        importBtn.setEnabled(!busy);
        serverInput.setEnabled(!busy);
        keyInput.setEnabled(!busy);
        labelInput.setEnabled(!busy);
        proxyInput.setEnabled(!busy);
        batchInput.setEnabled(!busy);
        syncNowBtn.setEnabled(sessionActive && !syncing);
        skipBtn.setEnabled(mode == Mode.BATCH && sessionActive);
        cancelBtn.setEnabled(busy);
    }

    private void setStatus(String text) {
        statusView.setText(text);
    }

    private void log(String text) {
        String time = new SimpleDateFormat("HH:mm:ss", Locale.ROOT).format(new Date());
        String cur = logView.getText().toString();
        if (cur.length() > 30_000) cur = cur.substring(cur.length() - 20_000);
        logView.setText(cur + "[" + time + "] " + text + "\n");
        logScroll.post(() -> logScroll.fullScroll(View.FOCUS_DOWN));
    }

    // ------------------------------------------------------------ config
    // 字段与 exe 版 config.json 一致：server / api_key / proxy（另存 label 方便单号）
    private void loadConfig() {
        SharedPreferences p = getSharedPreferences("config", MODE_PRIVATE);
        serverInput.setText(p.getString("server", ""));
        keyInput.setText(p.getString("api_key", ""));
        proxyInput.setText(p.getString("proxy", ""));
        labelInput.setText(p.getString("label", ""));
    }

    private void saveConfig() {
        getSharedPreferences("config", MODE_PRIVATE).edit()
                .putString("server", server())
                .putString("api_key", apiKey())
                .putString("proxy", proxyInput.getText().toString().trim())
                .putString("label", labelInput.getText().toString().trim())
                .apply();
    }

    private String server() {
        return SyncClient.normalizeServer(serverInput.getText().toString());
    }

    private String apiKey() {
        return keyInput.getText().toString().trim();
    }

    private boolean checkServerKey() {
        if (server().isEmpty() || apiKey().isEmpty()) {
            setStatus("服务地址和 API Key 都要填。");
            (server().isEmpty() ? serverInput : keyInput).requestFocus();
            return false;
        }
        serverInput.setText(server());
        saveConfig();
        return true;
    }

    // ------------------------------------------------------------ 测试
    private void onTestConnection() {
        if (!checkServerKey()) return;
        setStatus("正在测试连接…");
        String srv = server(), key = apiKey();
        new Thread(() -> {
            String msg = SyncClient.testConnection(srv, key);
            handler.post(() -> { setStatus(msg); log(msg); });
        }).start();
    }

    private void onTestProxy() {
        String raw = proxyInput.getText().toString().trim();
        if (raw.isEmpty()) {
            setStatus("先填代理再测试（批量逐号代理在上号时逐个自动测）。");
            proxyInput.requestFocus();
            return;
        }
        final ProxySpec spec;
        try {
            spec = ProxySpec.parse(raw);
        } catch (IllegalArgumentException e) {
            setStatus("✗ " + e.getMessage());
            log("✗ 代理格式不对：" + e.getMessage());
            return;
        }
        saveConfig();
        setStatus("正在测试代理 " + spec.masked() + " …");
        new Thread(() -> {
            String msg;
            try {
                long ms = UpstreamConnector.test(spec, PROXY_TEST_TIMEOUT_MS);
                msg = "✓ 代理可用 " + spec.masked() + "（经代理连 muse.ai:443 "
                        + ms + "ms）";
            } catch (Exception e) {
                msg = "✗ 代理不通 " + spec.masked() + "：" + e.getMessage();
            }
            String done = msg;
            handler.post(() -> { setStatus(done); log(done); });
        }).start();
    }

    // ------------------------------------------------------------ 单号
    private void onSingleLogin() {
        if (!checkServerKey()) return;
        String label = BatchParser.safeLabel(labelInput.getText().toString());
        if (label.isEmpty()) {
            label = "muse-" + (1000 + (int) (Math.random() * 9000));
            labelInput.setText(label);
            saveConfig();
        }
        mode = Mode.SINGLE;
        curItem = null;
        refreshButtons();
        startSession(label, "", "",
                proxyInput.getText().toString().trim(), null);
    }

    // ------------------------------------------------------------ 批量
    private void startBatch(String text) {
        if (mode != Mode.IDLE) return;
        if (!checkServerKey()) return;
        BatchParser.Parsed parsed = BatchParser.parse(text);
        for (String w : parsed.warnings) log(w);
        if (parsed.items.isEmpty()) {
            setStatus("批量文本里没有可用账号（格式：标签|邮箱|密码|代理）。");
            return;
        }
        batchItems = parsed.items;
        batchIndex = 0;
        batchRound = 0;
        mode = Mode.BATCH;
        refreshButtons();
        log("批量上号：共 " + batchItems.size() + " 个账号，号间隔 "
                + BATCH_INTERVAL_SEC + " 秒，失败重试 1 轮，单号超时 "
                + BATCH_TIMEOUT_SEC + " 秒。逐个登录，验证码/Google 需在下方窗口人工完成。");
        nextBatchItem();
    }

    private void nextBatchItem() {
        if (mode != Mode.BATCH) return;
        while (batchIndex < batchItems.size()) {
            BatchParser.Item it = batchItems.get(batchIndex++);
            boolean wanted = "pending".equals(it.status)
                    || (batchRound == 1 && "fail".equals(it.status) && !it.skipped);
            if (!wanted) continue;
            curItem = it;
            it.status = "running";
            it.attempts++;
            String proxyRaw = !it.proxy.trim().isEmpty()
                    ? it.proxy.trim()
                    : proxyInput.getText().toString().trim();
            int pos = batchItems.indexOf(it) + 1;
            if (!it.cookieLine.isEmpty()) {
                log("… [" + pos + "/" + batchItems.size() + "] " + it.label
                        + " cookie 行直同步（不登录）");
                sessionActive = true;
                syncing = true;
                curLabel = it.label;
                curProxy = null;
                refreshButtons();
                Map<String, String> cookies =
                        BatchParser.parseCookieLine(it.cookieLine);
                String bindProxy = bindProxyUrl(proxyRaw);
                String srv = server(), key = apiKey(), label = it.label;
                int token = ++runToken;
                new Thread(() -> {
                    boolean ok;
                    String msg;
                    if (!cookies.containsKey("hatch_sess")) {
                        ok = false;
                        msg = "cookie 行里没有 hatch_sess";
                    } else {
                        try {
                            msg = SyncClient.syncToServer(srv, key, label,
                                    cookies, bindProxy) + "（cookie 行直同步）";
                            ok = true;
                        } catch (Exception e) {
                            ok = false;
                            msg = e.getMessage();
                        }
                    }
                    boolean doneOk = ok;
                    String doneMsg = msg;
                    handler.post(() -> {
                        if (token != runToken) return;
                        finishSession(doneOk, doneMsg);
                    });
                }).start();
                return;
            }
            log("… [" + pos + "/" + batchItems.size() + "] " + it.label + " "
                    + BatchParser.maskEmail(it.email) + " 打开 WebView 登录"
                    + (batchRound == 1 ? "（重试轮）" : ""));
            startSession(it.label, it.email, it.password, proxyRaw, it);
            return;
        }
        // 本轮走完：有可重试失败号则进重试轮
        if (batchRound == 0) {
            boolean anyRetry = false;
            for (BatchParser.Item it : batchItems) {
                if ("fail".equals(it.status) && !it.skipped) anyRetry = true;
            }
            if (anyRetry) {
                batchRound = 1;
                batchIndex = 0;
                log("首轮结束，失败号进入重试轮…");
                nextBatchItem();
                return;
            }
        }
        finishBatch();
    }

    private void finishBatch() {
        int ok = 0, fail = 0;
        for (BatchParser.Item it : batchItems) {
            if ("ok".equals(it.status)) ok++;
            else fail++;
            it.password = ""; // 队列结束清内存里的密码
            it.cookieLine = "";
        }
        mode = Mode.IDLE;
        curItem = null;
        sessionActive = false;
        String msg = "批量结束：成功 " + ok + "，失败/跳过 " + fail
                + "（共 " + batchItems.size() + "）。";
        setStatus(msg);
        log(msg);
        refreshButtons();
    }

    /** 绑定用代理 URL：能解析则重组完整 URL，解析不了原样传给服务端报错。 */
    private String bindProxyUrl(String proxyRaw) {
        if (proxyRaw == null || proxyRaw.trim().isEmpty()) return "";
        try {
            return ProxySpec.parse(proxyRaw).serverUrl();
        } catch (IllegalArgumentException e) {
            return proxyRaw.trim();
        }
    }

    // ------------------------------------------------------------ 登录会话
    /**
     * 一个号的完整会话：测代理 -> 切 WebView 代理 -> 清隔离数据 -> 打开登录页
     * -> 轮询 hatch_sess -> 同步。任何一步失败走 finishSession(false, ...)。
     */
    private void startSession(String label, String email, String password,
                              String proxyRaw, BatchParser.Item item) {
        int token = ++runToken;
        sessionActive = true;
        syncing = false;
        curLabel = label;
        curEmail = email == null ? "" : email;
        curPassword = password == null ? "" : password;
        curProxy = null;
        fillTries = 0;
        pageLoaded = false;
        lastSess = "";
        sessStable = 0;
        deadlineMs = mode == Mode.BATCH
                ? System.currentTimeMillis() + BATCH_TIMEOUT_SEC * 1000L : 0;
        refreshButtons();

        if (proxyRaw == null || proxyRaw.trim().isEmpty()) {
            log("… " + label + " 未设代理，直连登录（防风控建议每号独立代理）");
            applyProxyAndOpen(token, null);
            return;
        }
        final ProxySpec spec;
        try {
            spec = ProxySpec.parse(proxyRaw);
        } catch (IllegalArgumentException e) {
            finishSession(false, "代理格式不对，已跳过（不直连登录）：" + e.getMessage());
            return;
        }
        curProxy = spec;
        setStatus("正在测试 " + label + " 的代理 " + spec.masked() + " …");
        new Thread(() -> {
            String err = null;
            long ms = 0;
            try {
                ms = UpstreamConnector.test(spec, PROXY_TEST_TIMEOUT_MS);
            } catch (Exception e) {
                err = e.getMessage();
            }
            String doneErr = err;
            long doneMs = ms;
            handler.post(() -> {
                if (token != runToken || !sessionActive) return;
                if (doneErr != null) {
                    finishSession(false, "代理不通 " + spec.masked() + "（" + doneErr
                            + "），已跳过，不直连登录防泄漏 IP");
                } else {
                    log("✓ " + label + " 代理可用 " + spec.masked()
                            + "（" + doneMs + "ms），WebView 走此代理登录");
                    applyProxyAndOpen(token, spec);
                }
            });
        }).start();
    }

    /** 把 WebView 流量切到该号代理（或清掉），完成后打开登录页。 */
    private void applyProxyAndOpen(int token, ProxySpec spec) {
        stopBridge();
        boolean supported = WebViewFeature.isFeatureSupported(
                WebViewFeature.PROXY_OVERRIDE);
        if (spec != null && !supported) {
            finishSession(false, "本机 WebView 不支持设代理（ProxyController 不可用），"
                    + "已跳过，不直连登录防泄漏 IP。请升级 Android System WebView 后重试");
            return;
        }
        if (!supported) { // 直连且不支持清代理：本来就没设过，直接开
            clearDataAndOpen(token);
            return;
        }
        Runnable open = () -> {
            if (token == runToken && sessionActive) clearDataAndOpen(token);
        };
        if (spec == null) {
            ProxyController.getInstance().clearProxyOverride(mainExecutor, open);
            return;
        }
        String rule;
        if (spec.hasAuth()) {
            // 规则带不了账密：本地回环桥带账密转发上游
            try {
                curBridge = new LocalProxyBridge(spec);
                int bridgePort = curBridge.start();
                rule = "http://127.0.0.1:" + bridgePort;
                log("… 带账密代理经本地桥转发（127.0.0.1:" + bridgePort
                        + " -> " + spec.masked() + "）");
            } catch (Exception e) {
                finishSession(false, "本地代理桥启动失败，已跳过：" + e.getMessage());
                return;
            }
        } else {
            rule = spec.webViewRule();
        }
        ProxyConfig.Builder builder = new ProxyConfig.Builder().addProxyRule(rule);
        // 服务器地址不走代理（WebView 里若打开工作台也直连）
        try {
            String host = new java.net.URL(server()).getHost();
            if (host != null && !host.isEmpty()) builder.addBypassRule(host);
        } catch (Exception ignored) {}
        builder.addBypassRule("127.0.0.1").addBypassRule("localhost");
        ProxyController.getInstance().setProxyOverride(
                builder.build(), mainExecutor, open);
    }

    /** 每号隔离：清全部 cookie / 存储 / 缓存 / 历史后再打开登录页。 */
    private void clearDataAndOpen(int token) {
        webView.stopLoading();
        webView.clearCache(true);
        webView.clearHistory();
        webView.clearFormData();
        webView.clearSslPreferences();
        WebStorage.getInstance().deleteAllData();
        CookieManager cm = CookieManager.getInstance();
        cm.removeSessionCookies(null);
        cm.removeAllCookies(removed -> {
            cm.flush();
            handler.post(() -> {
                if (token != runToken || !sessionActive) return;
                webContainer.setVisibility(View.VISIBLE);
                setStatus("已打开登录页（" + curLabel + "），请登录 muse.ai，"
                        + "检测到登录会自动同步，也可点「登录完成，同步」。");
                pageLoaded = false;
                webView.loadUrl(LOGIN_URL);
                handler.removeCallbacks(pollRunnable);
                handler.postDelayed(pollRunnable, 2_500);
                refreshButtons();
            });
        });
    }

    private Map<String, String> collectCookies() {
        Map<String, String> map = new LinkedHashMap<>();
        CookieManager cm = CookieManager.getInstance();
        // CookieManager.getCookie 含 HttpOnly；多域名合并去重
        String[] urls = {"https://muse.ai/", "https://www.muse.ai/"};
        for (String url : urls) {
            String header = cm.getCookie(url);
            if (header == null) continue;
            for (String kv : header.split(";", -1)) {
                kv = kv.trim();
                int eq = kv.indexOf('=');
                if (eq > 0) {
                    map.put(kv.substring(0, eq).trim(),
                            kv.substring(eq + 1).trim());
                }
            }
        }
        return map;
    }

    /** 批量自动填邮箱/密码（同 exe 版 JS）；验证码/Google 仍需人工。 */
    private void autofill() {
        fillTries++;
        String js = "(function(){function set(el,v){if(!el||!v||el.value)return;"
                + "var d=Object.getOwnPropertyDescriptor("
                + "window.HTMLInputElement.prototype,'value');"
                + "d.set.call(el,v);"
                + "el.dispatchEvent(new Event('input',{bubbles:true}));"
                + "el.dispatchEvent(new Event('change',{bubbles:true}));}"
                + "set(document.querySelector('input[type=email],"
                + "input[name*=email i],input[autocomplete*=email]'),'"
                + jsEscape(curEmail) + "');"
                + "set(document.querySelector('input[type=password]'),'"
                + jsEscape(curPassword) + "');})()";
        webView.evaluateJavascript(js, null);
    }

    private static String jsEscape(String v) {
        StringBuilder out = new StringBuilder();
        for (char c : v.toCharArray()) {
            if (c == '\\' || c == '\'') out.append('\\');
            if (c == '\n' || c == '\r') continue;
            out.append(c);
        }
        return out.toString();
    }

    private void onSyncNow() {
        if (!sessionActive || syncing) return;
        Map<String, String> cookies = collectCookies();
        if (!cookies.containsKey("hatch_sess")) {
            setStatus("✗ 还没读到登录 cookie，请在下方窗口登录 muse.ai 后再点同步。");
            return;
        }
        doSync(cookies);
    }

    private void doSync(Map<String, String> cookies) {
        syncing = true;
        handler.removeCallbacks(pollRunnable);
        setStatus("检测到登录，正在同步 cookie…");
        refreshButtons();
        String srv = server(), key = apiKey(), label = curLabel;
        String bindProxy = curProxy != null ? curProxy.serverUrl() : "";
        int token = runToken;
        new Thread(() -> {
            boolean ok;
            String msg;
            try {
                msg = SyncClient.syncToServer(srv, key, label, cookies, bindProxy)
                        + "（" + cookies.size() + " 条 cookie）";
                ok = true;
            } catch (Exception e) {
                ok = false;
                msg = e.getMessage() != null ? e.getMessage()
                        : "连不上服务器（检查服务地址）";
            }
            boolean doneOk = ok;
            String doneMsg = msg;
            handler.post(() -> {
                if (token != runToken) return;
                finishSession(doneOk, doneMsg);
            });
        }).start();
    }

    /** 会话收尾：停轮询/桥/代理、关登录页防直连残留流量、推进队列。 */
    private void finishSession(boolean ok, String msg) {
        handler.removeCallbacks(pollRunnable);
        sessionActive = false;
        syncing = false;
        curPassword = "";
        String label = curLabel;
        stopBridge();
        clearProxyOverrideQuietly();
        webView.stopLoading();
        webView.loadUrl("about:blank");
        webContainer.setVisibility(View.GONE);

        String line = (ok ? "✓ " : "✗ ") + label + " " + msg;
        setStatus(line);
        log(line);

        if (mode == Mode.BATCH && curItem != null) {
            curItem.status = ok ? "ok" : "fail";
            curItem.msg = msg;
            if (ok) curItem.password = "";
            curItem = null;
            refreshButtons();
            int token = runToken;
            log("… 号间隔 " + BATCH_INTERVAL_SEC + " 秒后继续（防风控）");
            handler.postDelayed(() -> {
                if (token == runToken && mode == Mode.BATCH) nextBatchItem();
            }, BATCH_INTERVAL_SEC * 1000L);
        } else {
            mode = Mode.IDLE;
            refreshButtons();
        }
    }

    private void stopBridge() {
        if (curBridge != null) {
            curBridge.stop();
            curBridge = null;
        }
    }

    private void clearProxyOverrideQuietly() {
        if (WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            ProxyController.getInstance().clearProxyOverride(mainExecutor, () -> {});
        }
    }

    private void onCancel() {
        if (mode == Mode.IDLE) return;
        runToken++;
        handler.removeCallbacks(pollRunnable);
        sessionActive = false;
        syncing = false;
        curPassword = "";
        stopBridge();
        clearProxyOverrideQuietly();
        webView.stopLoading();
        webView.loadUrl("about:blank");
        webContainer.setVisibility(View.GONE);
        if (mode == Mode.BATCH) {
            for (BatchParser.Item it : batchItems) {
                it.password = "";
                it.cookieLine = "";
            }
            log("批量已取消。");
        }
        mode = Mode.IDLE;
        curItem = null;
        setStatus("已取消。改好再点「登录并同步」或批量上号。");
        refreshButtons();
    }

    // ------------------------------------------------------------ 文件导入
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_IMPORT_FILE || resultCode != RESULT_OK
                || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        new Thread(() -> {
            String text = null;
            String err = null;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) throw new Exception("打不开文件");
                StringBuilder sb = new StringBuilder();
                BufferedReader br = new BufferedReader(
                        new InputStreamReader(in, StandardCharsets.UTF_8));
                String line;
                while ((line = br.readLine()) != null) sb.append(line).append('\n');
                text = sb.toString();
            } catch (Exception e) {
                err = e.getMessage();
            }
            String doneText = text, doneErr = err;
            handler.post(() -> {
                if (doneErr != null) {
                    setStatus("✗ 导入失败：" + doneErr);
                    log("✗ 导入文件失败：" + doneErr);
                } else {
                    log("已导入账号文件，开始批量上号（内容不回显，防密码进日志）。");
                    startBatch(doneText);
                }
            });
        }).start();
    }

    @Override
    public void onBackPressed() {
        if (webContainer.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        runToken++;
        handler.removeCallbacks(pollRunnable);
        stopBridge();
        clearProxyOverrideQuietly();
        if (webView != null) webView.destroy();
        super.onDestroy();
    }
}
