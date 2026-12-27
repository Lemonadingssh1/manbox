package com.manbox.app;

import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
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
