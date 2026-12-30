package com.muse2api.workbench.local;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 本地模式上号：内嵌 WebView 登录 muse.ai，CookieManager 抓 cookie
 * （含 HttpOnly）直接入本地账号池，不经任何服务器。
 *
 * 与账号登录器的区别：不清全部 cookie——工作台服务器模式的登录态也在
 * 同一个 CookieManager 里，清掉会把服务器模式登出。换号前点
 * 「清除 muse.ai 登录态」只过期 muse.ai 域名的 cookie；自动检测以
 * hatch_sess 变化为准（打开页面时已登录的旧号不会被误抓），
 * 也可手动点「保存当前登录到账号池」。
 * 注意：零第三方依赖下 WebView 无法设置每号代理（需 androidx.webkit），
 * 登录页走手机直连/系统代理；代理配置存账号上，协议流量按代理走。
 */
public class LoginActivity extends Activity {
    private static final int BG = Color.rgb(0x0D, 0x11, 0x1C);
    private static final int CARD = Color.rgb(0x16, 0x1D, 0x2E);
    private static final int TEXT = Color.rgb(0xE6, 0xEA, 0xF2);
    private static final int MUTED = Color.rgb(0x93, 0xA1, 0xB8);
    private static final int ACCENT = Color.rgb(0xF5, 0xB7, 0x31);
    private static final int BTN = Color.rgb(0x1E, 0x27, 0x3D);
    private static final String LOGIN_URL = "https://muse.ai";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private EditText labelInput;
    private EditText proxyInput;
    private TextView statusView;
    private WebView web;
    private String initialSess = "";
    private boolean saved = false;
    private boolean polling = false;

    private final Runnable poll = new Runnable() {
        @Override
        public void run() {
            if (!polling || saved) return;
            Map<String, String> cookies = collectCookies();
            String sess = cookies.get("hatch_sess");
            if (sess != null && !sess.isEmpty()
                    && !sess.equals(initialSess)) {
                saveCookies(cookies, true);
                return;
            }
            handler.postDelayed(this, 2000);
        }
    };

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
        b.setTextSize(14);
        b.setTextColor(primary ? Color.rgb(0x1A, 0x14, 0x02) : TEXT);
        b.setBackground(rounded(primary ? ACCENT : BTN, 10));
        b.setAllCaps(false);
        b.setPadding(dp(14), dp(9), dp(14), dp(9));
        return b;
    }

    private EditText input(String hint, String prefill) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setHintTextColor(Color.rgb(0x5B, 0x6B, 0x84));
        e.setTextColor(TEXT);
        e.setTextSize(15);
        e.setSingleLine(true);
        e.setInputType(InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        e.setBackground(rounded(BG, 10));
        e.setPadding(dp(12), dp(10), dp(12), dp(10));
        if (prefill != null && !prefill.isEmpty()) e.setText(prefill);
        return e;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LocalStore store = LocalStore.get(this);
        int next = store.rawAccounts().size() + 1;

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.VERTICAL);
        head.setPadding(dp(20), dp(20), dp(20), dp(12));

        TextView title = text("本地上号", 22, TEXT, true);
        head.addView(title);
        TextView sub = text("在下方登录 muse.ai，检测到登录自动存入本机账号池"
                + "（cookie 只存手机，不经服务器）。换号前先点「清除 muse.ai "
                + "登录态」。登录页走手机直连；代理填了会绑到该账号，"
                + "协议流量按代理走。", 13, MUTED, false);
        sub.setPadding(0, dp(6), 0, dp(14));
        head.addView(sub);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(rounded(CARD, 16));
        card.setPadding(dp(16), dp(16), dp(16), dp(16));
        card.addView(text("账号标签", 13, MUTED, false));
        labelInput = input("例如 muse-01", "muse-"
                + String.format(java.util.Locale.ROOT, "%02d", next));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(6);
        card.addView(labelInput, lp);
        TextView proxyLabel = text("代理（可空，空则走全局代理/直连）",
                13, MUTED, false);
        proxyLabel.setPadding(0, dp(12), 0, 0);
        card.addView(proxyLabel);
        proxyInput = input("socks5h://user:pass@host:port", "");
        LinearLayout.LayoutParams pp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        pp.topMargin = dp(6);
        card.addView(proxyInput, pp);
        head.addView(card);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, dp(12), 0, 0);
        Button saveBtn = button("保存当前登录", true);
        saveBtn.setOnClickListener(v -> {
            Map<String, String> cookies = collectCookies();
            if (!cookies.containsKey("hatch_sess")) {
                statusView.setText("还没读到登录 cookie，请先在下方登录 muse.ai。");
                return;
            }
            saveCookies(cookies, false);
        });
        row.addView(saveBtn, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button clearBtn = button("清除 muse.ai 登录态", false);
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        cp.leftMargin = dp(10);
        clearBtn.setOnClickListener(v -> clearMuseCookies());
        row.addView(clearBtn, cp);
        head.addView(row);

        statusView = text("", 13, MUTED, false);
        statusView.setPadding(0, dp(10), 0, 0);
        head.addView(statusView);

        ScrollView headScroll = new ScrollView(this);
        headScroll.addView(head);
        root.addView(headScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT));

        web = new WebView(this);
        web.setBackgroundColor(BG);
        setupWebView(web);
        root.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(root);

        Map<String, String> existing = collectCookies();
        initialSess = existing.getOrDefault("hatch_sess", "");
        if (!initialSess.isEmpty()) {
            statusView.setText("检测到 muse.ai 已有登录态：换号请先清除登录态再登录；"
                    + "就是这个号可直接点「保存当前登录」。");
        }
        web.loadUrl(LOGIN_URL);
        polling = true;
        handler.postDelayed(poll, 2500);
    }

    private void setupWebView(WebView wv) {
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        // 去掉 "; wv" 标记，减少被站点按内嵌 WebView 拦截的概率
        String ua = s.getUserAgentString();
        if (ua != null) s.setUserAgentString(ua.replace("; wv", ""));
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, true);
        wv.setWebViewClient(new WebViewClient());
        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog,
                                          boolean isUserGesture,
                                          Message resultMsg) {
                // OAuth 等弹窗：同 CookieManager 的对话框 WebView
                WebView popup = new WebView(LoginActivity.this);
                setupWebView(popup);
                AlertDialog dialog = new AlertDialog.Builder(LoginActivity.this)
                        .setView(popup)
                        .setNegativeButton("关闭", (d, w) -> popup.destroy())
                        .create();
                popup.setWebChromeClient(new WebChromeClient() {
                    @Override
                    public void onCloseWindow(WebView window) {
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

    private Map<String, String> collectCookies() {
        Map<String, String> map = new LinkedHashMap<>();
        CookieManager cm = CookieManager.getInstance();
        // getCookie 含 HttpOnly；多域名合并去重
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

    /** 只过期 muse.ai 域名的 cookie，不动服务器模式登录态。 */
    private void clearMuseCookies() {
        CookieManager cm = CookieManager.getInstance();
        Map<String, String> cookies = collectCookies();
        String[] urls = {"https://muse.ai/", "https://www.muse.ai/"};
        for (String name : cookies.keySet()) {
            for (String url : urls) {
                cm.setCookie(url, name
                        + "=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/");
                cm.setCookie(url, name
                        + "=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; "
                        + "domain=.muse.ai");
            }
        }
        cm.flush();
        // 不清 DOM Storage：服务器模式的页面状态也在里面
        initialSess = "";
        statusView.setText("已清除 muse.ai 登录态，正在打开登录页…");
        web.clearCache(true);
        web.clearHistory();
        web.loadUrl(LOGIN_URL);
        if (!polling) {
            polling = true;
            handler.postDelayed(poll, 2500);
        }
    }

    private void saveCookies(Map<String, String> cookies, boolean auto) {
        if (saved) return;
        String label = labelInput.getText().toString().trim();
        String proxy = proxyInput.getText().toString().trim();
        if (!proxy.isEmpty()) {
            try {
                LocalStore.normalizeProxy(proxy);
            } catch (IllegalArgumentException e) {
                statusView.setText("代理格式不对，未保存："
                        + "应为 socks5h://user:pass@host:port");
                return;
            }
        }
        try {
            JSONObject r = LocalStore.get(this)
                    .upsertByLogin(label, cookies, proxy);
            saved = true;
            polling = false;
            handler.removeCallbacks(poll);
            CookieManager.getInstance().flush();
            JSONObject account = r.optJSONObject("account");
            String name = account == null ? label
                    : account.optString("label", label);
            String msg = (r.optBoolean("updated") ? "已更新账号「" : "已存入账号「")
                    + name + "」（" + cookies.size() + " 条 cookie，只存本机）";
            Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
            setResult(RESULT_OK);
            finish();
        } catch (Exception e) {
            statusView.setText("保存失败：" + e.getMessage());
            if (auto) handler.postDelayed(poll, 3000);
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        polling = false;
        handler.removeCallbacks(poll);
        if (web != null) {
            ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
