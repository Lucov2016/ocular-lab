package com.lucov2016.ocularlab;

import android.annotation.SuppressLint;
import android.content.pm.ActivityInfo;
import android.graphics.Color;
import android.graphics.Rect;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "EyeBrowser")
public class EyeBrowserPlugin extends Plugin {
    private WebView browserWebView;
    private boolean isOpen = false;
    private boolean passthroughEnabled = false;
    private final Rect interactiveRect = new Rect(0, 0, 0, 0);
    private float currentZoomScale = 1.0f;

    @SuppressLint({"SetJavaScriptEnabled", "ClickableViewAccessibility"})
    private void ensureBrowserWebView() {
        if (browserWebView != null) return;

        browserWebView = new WebView(getContext());
        browserWebView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        WebSettings s = browserWebView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        // User-Agent Chrome Mobile padrão para evitar bloqueios em sites
        s.setUserAgentString(
                "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
        );

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(browserWebView, true);

        browserWebView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                JSObject ret = new JSObject();
                ret.put("url", url != null ? url : "");
                ret.put("title", view.getTitle() != null ? view.getTitle() : "");
                ret.put("canGoBack", view.canGoBack());
                ret.put("canGoForward", view.canGoForward());
                notifyListeners("pageChanged", ret);
            }
        });

        browserWebView.setWebChromeClient(new WebChromeClient());
        browserWebView.setVisibility(View.GONE);

        // Adiciona o WebView do navegador ATRÁS do WebView do Capacitor
        WebView capWebView = getBridge().getWebView();
        ViewGroup parent = (ViewGroup) capWebView.getParent();
        parent.addView(browserWebView, 0);

        // Pass-through inteligente: quando passthroughEnabled=true,
        // toques fora do botão flutuante (interactiveRect) vão direto para o site!
        capWebView.setOnTouchListener((v, event) -> {
            if (!isOpen || !passthroughEnabled || browserWebView == null) {
                return false;
            }
            int x = Math.round(event.getX());
            int y = Math.round(event.getY());
            if (!interactiveRect.isEmpty() && interactiveRect.contains(x, y)) {
                return false; // Deixa o Capacitor tratar o toque no botão flutuante
            }
            browserWebView.dispatchTouchEvent(event);
            return true;
        });
    }

    private String normalizeUrl(String raw) {
        if (raw == null) return "https://www.google.com";
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return "https://www.google.com";
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
            return trimmed;
        }
        if (trimmed.contains(".") && !trimmed.contains(" ")) {
            return "https://" + trimmed;
        }
        return "https://www.google.com/search?q=" + android.net.Uri.encode(trimmed);
    }

    @PluginMethod
    public void open(PluginCall call) {
        String url = normalizeUrl(call.getString("url", "https://www.google.com"));
        getActivity().runOnUiThread(() -> {
            ensureBrowserWebView();
            isOpen = true;
            currentZoomScale = 1.0f;
            browserWebView.setVisibility(View.VISIBLE);
            WebView capWebView = getBridge().getWebView();
            capWebView.setBackgroundColor(Color.TRANSPARENT);
            browserWebView.loadUrl(url);

            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("url", url);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void close(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            isOpen = false;
            passthroughEnabled = false;
            if (browserWebView != null) {
                browserWebView.setVisibility(View.GONE);
            }
            WebView capWebView = getBridge().getWebView();
            capWebView.setBackgroundColor(Color.parseColor("#0b1020"));
            call.resolve();
        });
    }

    @PluginMethod
    public void loadUrl(PluginCall call) {
        String url = normalizeUrl(call.getString("url", ""));
        getActivity().runOnUiThread(() -> {
            ensureBrowserWebView();
            if (!isOpen) {
                isOpen = true;
                browserWebView.setVisibility(View.VISIBLE);
                getBridge().getWebView().setBackgroundColor(Color.TRANSPARENT);
            }
            browserWebView.loadUrl(url);
            JSObject ret = new JSObject();
            ret.put("url", url);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void goBack(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (browserWebView != null && browserWebView.canGoBack()) {
                browserWebView.goBack();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void goForward(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (browserWebView != null && browserWebView.canGoForward()) {
                browserWebView.goForward();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void reload(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (browserWebView != null) {
                browserWebView.reload();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setPassthrough(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        float density = getContext().getResources().getDisplayMetrics().density;
        int left = Math.round(call.getFloat("left", 0f) * density);
        int top = Math.round(call.getFloat("top", 0f) * density);
        int right = Math.round(call.getFloat("right", 0f) * density);
        int bottom = Math.round(call.getFloat("bottom", 0f) * density);

        getActivity().runOnUiThread(() -> {
            passthroughEnabled = enabled;
            interactiveRect.set(left, top, right, bottom);
            call.resolve();
        });
    }

    @PluginMethod
    public void tapAt(PluginCall call) {
        float cssX = call.getFloat("x", 0f);
        float cssY = call.getFloat("y", 0f);
        float density = getContext().getResources().getDisplayMetrics().density;
        float px = cssX * density;
        float py = cssY * density;

        getActivity().runOnUiThread(() -> {
            if (browserWebView != null && isOpen) {
                long downTime = SystemClock.uptimeMillis();
                MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, px, py, 0);
                MotionEvent up = MotionEvent.obtain(downTime, downTime + 45, MotionEvent.ACTION_UP, px, py, 0);
                browserWebView.dispatchTouchEvent(down);
                browserWebView.dispatchTouchEvent(up);
                down.recycle();
                up.recycle();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void scrollBy(PluginCall call) {
        int dx = call.getInt("dx", 0);
        int dy = call.getInt("dy", 0);

        getActivity().runOnUiThread(() -> {
            if (browserWebView != null && isOpen) {
                String js = String.format("window.scrollBy({left:%d, top:%d, behavior:'instant'});", dx, dy);
                browserWebView.evaluateJavascript(js, null);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void adjustZoom(PluginCall call) {
        float delta = call.getFloat("delta", 0f);
        getActivity().runOnUiThread(() -> {
            if (browserWebView != null && isOpen) {
                currentZoomScale = Math.max(0.6f, Math.min(2.4f, currentZoomScale + delta));
                String js = String.format("document.documentElement.style.zoom = '%.2f';", currentZoomScale);
                browserWebView.evaluateJavascript(js, null);
                JSObject ret = new JSObject();
                ret.put("zoom", currentZoomScale);
                call.resolve(ret);
                return;
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setOrientation(PluginCall call) {
        String mode = call.getString("mode", "fullSensor");
        getActivity().runOnUiThread(() -> {
            int orient = ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR;
            if ("reversePortrait".equals(mode)) {
                orient = ActivityInfo.SCREEN_ORIENTATION_REVERSE_PORTRAIT;
            } else if ("portrait".equals(mode)) {
                orient = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
            }
            getActivity().setRequestedOrientation(orient);
            JSObject ret = new JSObject();
            ret.put("mode", mode);
            call.resolve(ret);
        });
    }

    public boolean handleBackButton() {
        if (isOpen && browserWebView != null && browserWebView.canGoBack()) {
            browserWebView.goBack();
            return true;
        }
        return false;
    }
}
