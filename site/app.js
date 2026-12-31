/* 漫匣官网：主题、滚动出现、按系统选择下载包 */
(() => {
  const root = document.documentElement;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- 主题 ---------- */
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  const themeBtn = document.getElementById('themeToggle');

  function applyTheme(theme) {
    if (theme === 'dark') root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    if (themeMeta) themeMeta.setAttribute('content', theme === 'dark' ? '#111519' : '#f3eee4');
  }

  function toggleTheme() {
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('manbox-site-theme', next); } catch (e) { /* 隐私模式 */ }
    if (document.startViewTransition && !reduce) {
      document.startViewTransition(() => applyTheme(next));
    } else {
      applyTheme(next);
    }
  }

  themeBtn?.addEventListener('click', toggleTheme);
  if (themeBtn) {
    themeBtn.setAttribute('aria-pressed', root.dataset.theme === 'dark' ? 'true' : 'false');
    themeBtn.addEventListener('click', () => {
      themeBtn.setAttribute('aria-pressed', root.dataset.theme === 'dark' ? 'true' : 'false');
    });
  }

  /* ---------- 顶栏滚动态 ---------- */
  const head = document.getElementById('siteHead');
  let headTick = false;
  function paintHead() {
    headTick = false;
    if (!head) return;
    head.classList.toggle('is-stuck', window.scrollY > 18);
  }
  window.addEventListener('scroll', () => {
    if (headTick) return;
    headTick = true;
    requestAnimationFrame(paintHead);
  }, { passive: true });
  paintHead();

  /* ---------- 滚动出现：内容默认可见，只有脚本真的跑起来才隐藏 ---------- */
  const revealNodes = [...document.querySelectorAll('[data-reveal]')];
  if (revealNodes.length) {
    revealNodes.forEach((node) => node.classList.add('reveal'));
    if ('IntersectionObserver' in window && !reduce) {
      const io = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add('in');
          io.unobserve(entry.target);
        });
      }, { rootMargin: '0px 0px -8% 0px', threshold: 0.06 });
      revealNodes.forEach((node) => io.observe(node));
    } else {
      revealNodes.forEach((node) => node.classList.add('in'));
    }
  }

  /* ---------- 按当前系统指向对应的安装包 ---------- */
  const files = {
    windows: {
      url: 'https://github.com/Lemonadingssh1/manbox/releases/download/v1.6.17/Manbox-Setup-1.6.17.exe',
      label: 'Windows 安装包 · 约 100 MB',
    },
    mac: {
      url: 'https://github.com/Lemonadingssh1/manbox/releases/download/v1.6.17/Manbox-1.6.17-arm64.dmg',
      label: 'macOS 安装包（Apple Silicon）· 约 100 MB',
    },
    macX64: {
      url: 'https://github.com/Lemonadingssh1/manbox/releases/download/v1.6.17/Manbox-1.6.17-x64.dmg',
      label: 'macOS 安装包（Intel）· 约 100 MB',
    },
    android: {
      url: 'https://github.com/Lemonadingssh1/manbox/releases/download/v1.6.17/Manbox-1.6.17.apk',
      label: 'Android 安装包 · 约 3.8 MB',
    },
    ios: {
      url: 'https://github.com/Lemonadingssh1/manbox/releases/download/v1.6.17/Manbox-1.6.17.ipa',
      label: 'iOS 安装包 · 约 2.2 MB',
    },
  };

  function detectOS() {
    const ua = navigator.userAgent || '';
    if (/android/i.test(ua)) return 'android';
    if (/iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
    if (/windows|win32|win64/i.test(ua) || /^win/i.test(navigator.platform || '')) return 'windows';
    if (/macintosh|mac os x/i.test(ua)) return 'mac';
    return '';
  }

  const os = detectOS();
  const heroDownload = document.getElementById('heroDownload');
  const heroFile = document.getElementById('heroFile');
  const picked = files[os];
  if (heroDownload && picked) {
    heroDownload.href = picked.url;
    heroDownload.setAttribute('rel', 'noopener');
  }
  if (heroFile && picked) heroFile.textContent = picked.label;
  /* Mac 上再按架构细化一次：能读到 x86 就换成 Intel 包 */
  if (os === 'mac' && heroDownload && navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(['architecture']).then((v) => {
      if (v && v.architecture === 'x86') {
        heroDownload.href = files.macX64.url;
        if (heroFile) heroFile.textContent = files.macX64.label;
      }
    }).catch(() => {});
  }
})();
