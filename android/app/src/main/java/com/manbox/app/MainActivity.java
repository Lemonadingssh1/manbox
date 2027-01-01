package com.manbox.app;

import android.os.Bundle;
import android.view.KeyEvent;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private long volUpAt = 0;
    private long volDownAt = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // 默认在前台保持屏幕常亮；设置里的开关会通过 ManboxNative.setKeepAwake 改掉
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            webView.addJavascriptInterface(new KeepAwakeBridge(this), "ManboxNative");
        }
    }

    /* 网页设置里的「前台保持屏幕常亮」开关 */
    private static class KeepAwakeBridge {
        private final MainActivity act;

        KeepAwakeBridge(MainActivity act) {
            this.act = act;
        }

        @JavascriptInterface
        public void setKeepAwake(final boolean on) {
            act.runOnUiThread(() -> {
                if (on) {
                    act.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    act.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        // 同时按音量 + 与 - 触发老板模式：只旁路通知网页，不拦截系统音量
        if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
            long now = System.currentTimeMillis();
            if (event.getKeyCode() == KeyEvent.KEYCODE_VOLUME_UP) volUpAt = now;
            else if (event.getKeyCode() == KeyEvent.KEYCODE_VOLUME_DOWN) volDownAt = now;
            if (volUpAt > 0 && volDownAt > 0 && Math.abs(volUpAt - volDownAt) < 800) {
                volUpAt = 0;
                volDownAt = 0;
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null) {
                    webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('manbox:volume-boss'))",
                        null
                    );
                }
            }
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    public void onBackPressed() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            exitApp();
            return;
        }
        // 先问网页：阅读器 / 详情 / 其它页都能逐级返回，网页说没处理才退出
        webView.evaluateJavascript(
            "(function(){try{return window.manboxBack ? !!window.manboxBack() : false;}catch(e){return false;}})()",
            value -> {
                if (!"true".equals(value)) exitApp();
            }
        );
    }

    private void exitApp() {
        super.onBackPressed();
    }
}
