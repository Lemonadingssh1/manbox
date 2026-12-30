/* 漫匣 Manbox — 新手引导（guided tour）
   聚光遮罩 + 跟随目标的提示卡；只依赖 db.js / ui.js，不改动其它模块。
   导出：TOURS / initTours / startTour / tourRunning */

import { getKV, setKV } from './db.js';
import { esc, toast } from './ui.js';

const DONE_KEY = 'tour.done';
const ENABLED_KEY = 'tour.enabled';
const AUTO_DELAY = 700;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pick = (sel) => { try { return document.querySelector(sel); } catch (err) { return null; } };

/* ─────────────── 教程内容 ─────────────── */

const DEFS = [
  {
    id: 'library',
    title: '书架',
    desc: '导入、搜索与筛选、排序视图、多选、继续阅读',
    view: 'library',
    steps: [
      {
        selector: '#nav-import',
        title: '导入从这颗键开始',
        text: '点它选一个 .zip；也可以直接把 zip 拖进窗口。扫描版整包、多层文件夹打包都能解，中文文件名有 GBK 兜底。',
      },
      {
        selector: '#search',
        title: '一个框搜三样',
        text: '书名、作者、标签都能搜；下面「模糊筛选」开着时，筛选词出现在系列名里也算命中，书多的库能少打几个字。',
      },
      {
        selector: '#view-seg',
        title: '书封 / 书脊',
        text: '书封看封面，书脊像真书架一样竖排，一屏能扫几十本，找旧书更快。切换只换排法，藏书和筛选状态都不动。',
      },
      {
        selector: '#lib-sort',
        title: '排序与升降序',
        text: '除了「最近添加」，还能按作品名、作者、页数、卷数、评分、出版日期、序列号排；右边那颗小箭头一点就翻转升降序。',
      },
      {
        selector: ['#tag-trigger', '#author-trigger', '.lib-tools'],
        title: '筛选能「必须 / 排除」',
        text: '标签和作者点一下是「包含」，再点是「必须」，第三次是「排除」，混着点就能问出「有 A 不要 B」；旁边的「模糊筛选」决定筛选词是否按包含匹配标题和系列名。',
        pad: 5,
      },
      {
        selector: ['#continue-wrap', '.lib-head'],
        title: '继续阅读与最近添加',
        text: '有阅读记录时，这块横排上次没读完的书，点封面直接回到那一页；新导入的书按「最近添加」排在「全部藏书」最前面。',
        pad: 8,
      },
      {
        selector: ['#grid .book', '#shelf .spine', '#empty'],
        title: '点封面开详情',
        text: '单击封面打开右侧详情：改书名作者、打分、刷新封面、分卷都在里面；删除这类危险操作单独放在抽屉最下面。',
      },
    ],
  },
  {
    id: 'reader',
    title: '阅读器',
    desc: '三种翻页手感、缩放、译层、上色与快捷键',
    steps: [
      {
        selector: '#rd-top',
        title: '顶部这条：返回与资料',
        text: '左边返回书架，右边「⋯」就是当前这本的详情；书名下面是作者与卷号，多卷漫画中间会多出上一话 / 下一话。',
      },
      {
        selector: '#rd-modes',
        title: '三种翻页手感',
        text: '左滑、右滑、滚动随时切：右滑是日漫方向，键盘 ← → 会跟着反过来；滚动模式最适合长条漫，滚到底自动进下一页。',
      },
      {
        selector: '#rd-slider-wrap',
        title: '拖一下跳几十页',
        text: '拖动滑块能跨页跳，松手就落位；左边两个数字是本卷当前页与总页数，读到哪都自动记住，下次从这页继续。',
      },
      {
        selector: '#rd-fit',
        title: '整页 / 适宽',
        text: '整页不裁切，适宽更适合条漫和双页跨图；适宽状态下先把这一页滚完再翻页，不会一翻就漏掉半张图。',
      },
      {
        selector: '#rd-txtoggle',
        title: '译层与原图来回切',
        text: '跑过轻量 OCR 之后，「译层」开关整层译文气泡；左边的按钮在原图和本地译图（Koharu 成品页）之间切换。',
      },
      {
        selector: '#rd-color',
        title: 'AI 上色只算一次',
        text: '按「上色」开始给整条页流上色，第一次会弹选页面板，全选就是整卷；算过按页缓存，再打开秒出，随时能关回原图。',
      },
      {
        selector: '#rd-trans',
        title: '整页译制',
        text: '「译」打开译制面板：Koharu 本地译制会抹字、翻译、嵌字出成品图；轻量 OCR 只叠悬浮译文，不替换原图。',
      },
      {
        selector: '#rd-page',
        title: '双击与滚轮的小动作',
        text: '双击画面放大到 2.2 倍，再双击复原；Ctrl + 滚轮单独缩放当前页，放大后滚轮变平移。Esc 退出阅读器。',
      },
    ],
  },
  {
    id: 'sync',
    title: '云同步',
    desc: '同一 Wi-Fi 直连收发：模式、设备、内容与地址',
    view: 'sync',
    steps: [
      {
        selector: '#lan-modes',
        title: '发送 / 接收 / 完全同步',
        text: '发送把本机的书推过去，接收从对方取，完全同步只补两边缺的，一本都不会删。三种模式共用同一套勾选与进度。',
      },
      {
        selector: '#lan-me-name',
        title: '先给对方认得出的名字',
        text: '这里填的名字会出现在对方的设备列表里；改完立刻生效，下次连同一台电脑还会沿用。',
      },
      {
        selector: '.lan-scanbar',
        title: '搜索设备，扫不到就填网段',
        text: '点「搜索设备」后上面的雷达开始转，扫到的设备直接列在下面；一直扫不到就把网段填成 192.168.x 再扫一次。',
      },
      {
        selector: '#lan-ov-target',
        title: '发给谁、多大，先看清楚',
        text: '这张概览先告诉你目标设备、几本、几页、预计多大，确认没错再开始，免得整个书库糊里糊涂传一遍。',
      },
      {
        selector: '#lan-opts',
        title: '传什么，由这几行决定',
        text: '发送面板里「查重」只发对方没有的，「资料同步」只更新已有书的名称、作者、标签与页数；这里再决定带不带图片、译图、彩漫和隐私空间的漫画。',
      },
      {
        selector: ['#lan-go-send', '#lan-go-recv', '#lan-go-both'],
        title: '开始之后可以走开',
        text: '进度落在页面底部的「进度」卡里，切回书架继续看也不会中断；接收方需要点一次「同意」才会写进书库。',
      },
    ],
  },
  {
    id: 'backup',
    title: '备份',
    desc: '导出 .manbox、导入合并、隐私与密码',
    view: 'backup',
    steps: [
      {
        selector: '.backup-card .about',
        title: '一个文件装下整套书库',
        text: '除了漫画与元数据，还能带上阅读进度、设置、书名翻译、译文 / 彩漫缓存，甚至上色模型；具体勾哪些在导出弹窗里定。',
      },
      {
        selector: '#backup-export',
        title: '导出',
        text: '点它设一个密码就开始打包，AES-256-GCM 加密，普通解压工具打不开；图片按原字节写入，不会被重新压缩。',
      },
      {
        selector: '#backup-with-private',
        title: '隐私书架默认不出去',
        text: '不勾这项，隐私空间里的书永远不会写进备份；勾了还要再输一次隐私空间密码，文件里才会有它们。',
      },
      {
        selector: '#backup-import',
        title: '导入到新设备',
        text: '把 .manbox 拖进来或点开选择，输同一个密码即可；已存在的书会跳过，本机的阅读进度不会被旧文件覆盖。',
      },
      {
        selector: '.backup-note',
        title: '密码忘了就真打不开',
        text: '密码不写进文件，也没有后门；导完建议放移动硬盘或自己的网盘，换设备之前再补一份最新的。',
      },
    ],
  },
  {
    id: 'settings',
    title: '设置',
    desc: '主题、语言、隐私模式、隐私空间入口与存储',
    view: 'settings',
    steps: [
      {
        selector: '#pref-theme',
        title: '主题：三种',
        text: '浅色、深色、跟随系统；切换是整页叠化，阅读器和各个面板会一起变，选「跟随系统」就跟着系统深浅色走。',
      },
      {
        selector: '#pref-lang',
        title: '语言改完立即生效',
        text: '中文 / English / 日本語，界面当场重绘；书架上的书名翻译也按这个语言决定目标语，译文会缓存在本机。',
      },
      {
        selector: '#pref-privacy-cover',
        title: '公共场合的三件套',
        text: '「模糊封面」「模糊书名」一起开，书架只剩轮廓；再开「书名用序号」，标题会变成 01、02，原名只在编辑里出现。',
      },
      {
        selector: '#pref-privacy-tags',
        title: '隐藏标签',
        text: '会同时收起书架、详情里的标签和标签筛选器，截图或投屏时最干净；只影响显示，标签本身不会被删掉。',
      },
      {
        selector: '#privacy-entry',
        title: '隐私空间入口在这颗小圆点上',
        text: '最下面「关于漫匣」卡片里那颗小圆点就是入口：第一次点会让你设六位密码。里面的老板模式可以改快捷键（默认 Ctrl+Alt+M）、连点次数和伪装外观。',
      },
      {
        selector: '#storage-card',
        title: '把书库搬到别的盘',
        text: '桌面版可以填路径或选目录后迁移整套书库，完成后自动重启；原目录不会自动删除，确认没问题再自己清理。',
      },
      {
        selector: '#btn-reset-settings',
        title: '数据都在这张卡里',
        text: '上面是本地占用、藏书数与总页数；「恢复默认设置」只动偏好，「清空本机数据」连书一起删，两个都会先弹确认。',
      },
    ],
  },
  {
    id: 'detail',
    title: '书籍详情',
    desc: '书信息、评分、阅读进度与危险操作',
    view: 'library',
    before: async () => {
      if (isDetailOpen()) return;
      const card = pick('#grid .book[data-id]') || pick('#shelf .spine[data-id]');
      if (card) card.click();
      await wait(260);
    },
    steps: [
      {
        selector: '.dt-title',
        title: '书名、作者、标签都能改',
        text: '点下面的「编辑」能改书名、作者和简介；点作者名会按这个作者筛选书架，标签点一下也能直接筛。',
      },
      {
        selector: '.dt-stats',
        title: '页数 / 已读 / 上次停在哪',
        text: '三个数字分别是总页数、已读百分比和上次停在第几页；换设备时靠同步或 .manbox 带走的就是这些记录。',
      },
      {
        selector: '.dt-actions',
        title: '主按钮与系列',
        text: '主按钮是继续读 / 开始读，旁边是编辑和刷新封面；多卷漫画这里还会多出「标记系列 / 拆分系列」。',
      },
      {
        selector: '.dt-actions [data-act="delete"]',
        title: '删除没有回收站',
        text: '这颗危险色按钮会连原图一起从本机抹掉；想留退路，先在备份页导一份 .manbox，再回来删。',
      },
      {
        selector: '#sheet-close',
        title: '关掉抽屉',
        text: '右上角关闭，Esc 也行；抽屉打开时书架滚动位置不会跳，关掉还停在原来那一格。',
      },
    ],
  },
  {
    id: 'privacy',
    title: '隐私空间',
    desc: '进入方式、选书、闲置隐藏与退出',
    view: 'library',
    guard: 'privacy',
    steps: [
      {
        selector: '#privacy-exit-top',
        title: '现在就在隐私空间里',
        text: '书架右上角多出「退出隐私空间」；离开程序超过一分钟再回来，会要求重新输六位密码。',
      },
      {
        selector: '#lib-select-btn',
        title: '空间里的多选',
        text: '和外面一样：点「选择」进入多选，或按住一本约 0.4 秒再拖动刷选一片；选完可以把书移出隐私空间，也可以批量删掉。',
      },
      {
        selector: '#lib-add-private',
        title: '从主书架搬书进来',
        text: '「添加漫画」会切回主书架让你挑，选中后一次搬进来；搬完主书架和搜索结果里都不会再出现。',
      },
      {
        selector: '#pref-privacy-idle',
        view: 'settings',
        title: '闲置自动隐藏',
        text: '超过设定时间（默认 30 秒）没有操作，整个画面会模糊或变黑，动一下鼠标就回来；秒数和「模糊 / 黑屏」在下面两行改。',
      },
      {
        selector: '#pref-boss-hotkey',
        view: 'settings',
        title: '老板模式快捷键',
        text: '默认 Ctrl+Alt+M，也能改成别的组合；连点窗口 4 下、部分设备同按音量 + / − 同样能触发，整个程序立刻换成普通应用的样子。',
      },
      {
        selector: '#privacy-exit',
        view: 'settings',
        title: '退出与收起',
        text: '退出后隐私书不会出现在主书架，Comic / Pixiv 入口也一起收起；下次还是从设置里那颗小圆点进来。',
      },
    ],
  },
];

export const TOURS = DEFS.map(({ id, title, desc }) => ({ id, title, desc }));

const byId = (id) => DEFS.find((t) => t.id === id) || null;

/* ─────────────── 运行状态 ─────────────── */

let inited = false;
let enabled = true;
let done = {};
let session = null;
let autoTimer = 0;
let hideTimer = 0;
let reflowTimer = 0;
let reflowFrame = 0;
let UI = null;

const activeView = () => {
  const v = pick('.view.is-active');
  return v ? v.id.replace(/^view-/, '') : '';
};
const inPrivacy = () => document.body.classList.contains('privacy-space');
const readerOpen = () => {
  const reader = pick('#reader');
  return document.body.classList.contains('reader-open') || (!!reader && !reader.hidden);
};
const isDetailOpen = () => {
  const sheet = pick('#sheet');
  return !!sheet && !sheet.hidden;
};
const isModalOpen = () => document.body.classList.contains('is-dialog')
  || !!pick('.confirm:not([hidden])')
  || !!pick('#busy:not([hidden])');

export function tourRunning() {
  return !!session;
}

/* ─────────────── 几何与可见性 ─────────────── */

function visible(el) {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden]')) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 2 && r.height > 2;
}

function onScreen(el) {
  const r = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  return r.bottom > 6 && r.right > 6 && r.top < vh - 6 && r.left < vw - 6;
}

async function navTo(view) {
  if (!view || activeView() === view) return false;
  window.dispatchEvent(new CustomEvent('manbox:nav', { detail: { view } }));
  return true;
}

/* ─────────────── 遮罩与提示卡 ─────────────── */

function ensureDom() {
  if (UI) return UI;
  let root = document.querySelector('.tour-layer');
  if (!root) {
    root = document.createElement('div');
    root.className = 'tour-layer';
    document.body.appendChild(root);
  } else {
    root.className = 'tour-layer';
  }
  root.hidden = true;
  root.innerHTML = `
    <i class="tour-shade" data-side="top"></i>
    <i class="tour-shade" data-side="bottom"></i>
    <i class="tour-shade" data-side="left"></i>
    <i class="tour-shade" data-side="right"></i>
    <i class="tour-ring" aria-hidden="true"></i>
    <div class="tour-card" role="dialog" tabindex="-1" aria-modal="false" aria-labelledby="tour-card-title">
      <i class="tour-arrow" aria-hidden="true"></i>
      <button class="tour-x" type="button" data-tour-act="skip" aria-label="关闭引导">
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.4 1.4l7.2 7.2M8.6 1.4L1.4 8.6" stroke="currentColor" stroke-width="1.3"/></svg>
      </button>
      <p class="tour-kicker"></p>
      <h4 class="tour-title" id="tour-card-title"></h4>
      <p class="tour-text"></p>
      <div class="tour-foot">
        <div class="tour-dots"></div>
        <div class="tour-acts">
          <button class="tour-btn" type="button" data-tour-act="skip">跳过</button>
          <button class="tour-btn" type="button" data-tour-act="prev">上一步</button>
          <button class="tour-btn primary" type="button" data-tour-act="next">下一步</button>
        </div>
      </div>
    </div>`;

  UI = {
    root,
    shades: {
      top: root.querySelector('[data-side="top"]'),
      bottom: root.querySelector('[data-side="bottom"]'),
      left: root.querySelector('[data-side="left"]'),
      right: root.querySelector('[data-side="right"]'),
    },
    ring: root.querySelector('.tour-ring'),
    card: root.querySelector('.tour-card'),
    arrow: root.querySelector('.tour-arrow'),
    kicker: root.querySelector('.tour-kicker'),
    title: root.querySelector('.tour-title'),
    text: root.querySelector('.tour-text'),
    dots: root.querySelector('.tour-dots'),
    prev: root.querySelector('[data-tour-act="prev"]'),
    next: root.querySelector('[data-tour-act="next"]'),
  };

  const card = UI.card;
  const stop = (e) => e.stopPropagation();
  ['click', 'pointerdown', 'dblclick', 'wheel', 'contextmenu'].forEach((name) => {
    card.addEventListener(name, stop);
  });
  card.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tour-act]');
    if (btn) {
      const act = btn.dataset.tourAct;
      if (act === 'next') stepTo(stepCursor() + 1);
      else if (act === 'prev') stepTo(stepCursor() - 1);
      else endTour('skip');
      return;
    }
    const dot = e.target.closest('[data-dot]');
    if (dot) stepTo(Number(dot.dataset.dot) || 0);
  });
  return UI;
}

function setHole(hole) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const x = Math.max(0, Math.min(vw, hole.left));
  const y = Math.max(0, Math.min(vh, hole.top));
  const w = Math.max(0, Math.min(vw - x, hole.width));
  const h = Math.max(0, Math.min(vh - y, hole.height));
  const right = x + w;
  const bottom = y + h;
  const s = UI.shades;
  s.top.style.cssText = 'left:0;top:0;width:' + vw + 'px;height:' + y + 'px;';
  s.bottom.style.cssText = 'left:0;top:' + bottom + 'px;width:' + vw + 'px;height:' + Math.max(0, vh - bottom) + 'px;';
  s.left.style.cssText = 'left:0;top:' + y + 'px;width:' + x + 'px;height:' + h + 'px;';
  s.right.style.cssText = 'left:' + right + 'px;top:' + y + 'px;width:' + Math.max(0, vw - right) + 'px;height:' + h + 'px;';
  UI.ring.style.cssText = 'left:' + (x - 4) + 'px;top:' + (y - 4) + 'px;width:' + (w + 8) + 'px;height:' + (h + 8) + 'px;';
}

function resetHole() {
  setHole({ left: window.innerWidth / 2, top: window.innerHeight / 2, width: 0, height: 0 });
}

function placeCard(hole, step) {
  const card = UI.card;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;
  const gap = 18;
  const w = card.offsetWidth || 340;
  const h = card.offsetHeight || 180;
  const space = {
    top: hole.top - margin,
    bottom: vh - (hole.top + hole.height) - margin,
    left: hole.left - margin,
    right: vw - (hole.left + hole.width) - margin,
  };
  const fits = (p) => {
    if (p === 'top') return space.top >= h + gap;
    if (p === 'bottom') return space.bottom >= h + gap;
    if (p === 'left') return space.left >= w + gap;
    return space.right >= w + gap;
  };
  let place = '';
  if (step.placement && fits(step.placement)) place = step.placement;
  else if (fits('bottom')) place = 'bottom';
  else if (fits('top')) place = 'top';
  else if (fits('right')) place = 'right';
  else if (fits('left')) place = 'left';
  else place = space.bottom >= space.top ? 'bottom' : 'top';

  const cx = hole.left + hole.width / 2;
  const cy = hole.top + hole.height / 2;
  let left = 0;
  let top = 0;
  if (place === 'bottom') {
    left = cx - w / 2;
    top = hole.top + hole.height + gap;
  } else if (place === 'top') {
    left = cx - w / 2;
    top = hole.top - gap - h;
  } else if (place === 'right') {
    left = hole.left + hole.width + gap;
    top = cy - h / 2;
  } else {
    left = hole.left - gap - w;
    top = cy - h / 2;
  }
  left = Math.max(margin, Math.min(vw - w - margin, left));
  top = Math.max(margin, Math.min(vh - h - margin, top));

  card.dataset.placement = place;
  card.style.left = Math.round(left) + 'px';
  card.style.top = Math.round(top) + 'px';

  const arrow = UI.arrow;
  arrow.style.left = arrow.style.right = arrow.style.top = arrow.style.bottom = 'auto';
  if (place === 'bottom' || place === 'top') {
    const ax = Math.max(18, Math.min(w - 18, cx - left));
    arrow.style.left = Math.round(ax - 7) + 'px';
    if (place === 'bottom') arrow.style.top = '-7px';
    else arrow.style.bottom = '-7px';
  } else {
    const ay = Math.max(18, Math.min(h - 18, cy - top));
    arrow.style.top = Math.round(ay - 7) + 'px';
    if (place === 'right') arrow.style.left = '-7px';
    else arrow.style.right = '-7px';
  }
}

function paint(el, step) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = step.pad != null ? step.pad : 6;
  const r = el.getBoundingClientRect();
  let left = Math.max(0, r.left - pad);
  let top = Math.max(0, r.top - pad);
  let width = Math.max(20, Math.min(vw, r.right + pad) - left);
  let height = Math.max(20, Math.min(vh, r.bottom + pad) - top);
  const maxH = vh - 88;
  const maxW = vw - 32;
  if (height > maxH) {
    height = maxH;
    top = Math.max(6, Math.min(vh - maxH - 6, top));
  }
  if (width > maxW) {
    width = maxW;
    left = Math.max(6, Math.min(vw - maxW - 6, left));
  }
  const hole = { left, top, width, height };
  setHole(hole);
  placeCard(hole, step);
  if (UI.root.classList.contains('is-seed')) {
    requestAnimationFrame(() => {
      if (UI) UI.root.classList.remove('is-seed');
    });
  }
}

function renderStep(step, index) {
  const def = session.def;
  const total = def.steps.length;
  UI.kicker.textContent = String(index + 1).padStart(2, '0') + ' / ' + String(total).padStart(2, '0') + ' · ' + def.title;
  UI.title.textContent = step.title;
  UI.text.textContent = step.text;
  Array.from(UI.dots.children).forEach((dot, i) => dot.classList.toggle('is-on', i === index));
  UI.prev.disabled = index === 0;
  UI.next.textContent = index === total - 1 ? '完成' : '下一步';
  UI.card.classList.remove('is-swap');
  void UI.card.offsetWidth;
  UI.card.classList.add('is-swap');
  session.index = index;
  session.step = step;
}

/* ─────────────── 步骤推进 ─────────────── */

async function resolveTarget(step) {
  const list = typeof step.selector === 'function' ? [step.selector] : [].concat(step.selector || []);
  for (const item of list) {
    const el = typeof item === 'function' ? item() : pick(item);
    if (el && visible(el) && onScreen(el)) return el;
  }
  /* 存在但不在视野：先滚进视野再看一次 */
  for (const item of list) {
    const el = typeof item === 'function' ? item() : pick(item);
    if (!el || !el.isConnected || el.closest('[hidden]')) continue;
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
    await wait(420);
    if (visible(el) && onScreen(el)) return el;
  }
  for (const item of list) {
    const el = typeof item === 'function' ? item() : pick(item);
    if (el && visible(el)) return el;
  }
  return null;
}

/* 连点时以「将要显示的那一步」为准，避免快速点击把进度吞掉 */
function stepCursor() {
  if (!session) return 0;
  return session.want >= 0 ? session.want : session.index;
}

async function stepTo(index) {
  if (!session) return;
  const { def } = session;
  const steps = def.steps;
  if (index >= steps.length) {
    session.want = steps.length;
    endTour('done');
    return;
  }
  if (index < 0) index = 0;
  session.want = index;
  const token = ++session.token;
  /* 换步时先松开旧目标，避免滚动动画期间遮罩还跟着上一处跑 */
  if (session.target) {
    session.target.classList.remove('is-tour-focus');
    session.target = null;
  }
  session.step = null;
  const step = steps[index];
  session.navGuard = Date.now();
  const moved = await navTo(step.view || def.view);
  if (!session || token !== session.token) return;
  if (moved) await wait(320);
  const preps = [];
  if (index === 0 && def.before && !session.booted) {
    session.booted = true;
    preps.push(def.before);
  }
  if (step.before) preps.push(step.before);
  if (preps.length) session.navGuard = Date.now();
  for (const prep of preps) {
    try { await prep(); } catch (err) { /* 准备动作失败也照常定位 */ }
    if (!session || token !== session.token) return;
  }
  await wait(320);
  if (!session || token !== session.token) return;

  const el = await resolveTarget(step);
  if (!session || token !== session.token) return;
  if (!el) {
    if (index + 1 >= steps.length) endTour('done');
    else stepTo(index + 1);
    return;
  }
  if (session.target && session.target !== el) session.target.classList.remove('is-tour-focus');
  session.target = el;
  el.classList.add('is-tour-focus');
  renderStep(step, index);
  paint(el, step);
  UI.card.focus({ preventScroll: true });
  if (step.after) {
    try { await step.after(el); } catch (err) { /* 收尾动作失败不影响引导 */ }
  }
}

/* ─────────────── 生命周期 ─────────────── */

function buildDots(count) {
  let html = '';
  for (let i = 0; i < count; i++) {
    html += '<button class="tour-dot" type="button" data-dot="' + i + '" aria-label="第 ' + (i + 1) + ' 步"></button>';
  }
  UI.dots.innerHTML = html;
}

function onKey(e) {
  if (!session) return;
  /* 引导期间弹出确认框 / 密码框时，把键盘交还给弹窗 */
  if (isModalOpen()) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    endTour('skip');
    return;
  }
  if (e.key === 'ArrowRight' || e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    stepTo(stepCursor() + 1);
    return;
  }
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    e.stopPropagation();
    stepTo(stepCursor() - 1);
  }
}

function onReflow() {
  if (!session || !session.target) return;
  UI.root.classList.add('is-tracking');
  clearTimeout(reflowTimer);
  reflowTimer = setTimeout(() => {
    if (UI) UI.root.classList.remove('is-tracking');
  }, 150);
  if (reflowFrame) return;
  reflowFrame = requestAnimationFrame(() => {
    reflowFrame = 0;
    if (!session || !session.target || !session.step) return;
    if (!session.target.isConnected) return;
    paint(session.target, session.step);
  });
}

function bindSession() {
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onReflow, { passive: true });
  window.addEventListener('scroll', onReflow, true);
}

function unbindSession() {
  window.removeEventListener('keydown', onKey, true);
  window.removeEventListener('resize', onReflow);
  window.removeEventListener('scroll', onReflow, true);
  if (reflowFrame) cancelAnimationFrame(reflowFrame);
  reflowFrame = 0;
  clearTimeout(reflowTimer);
}

function endTour(reason) {
  if (!session) return;
  const { def, target, openedSheet } = session;
  session = null;
  unbindSession();
  if (target) target.classList.remove('is-tour-focus');
  document.body.classList.remove('is-touring');
  UI.root.classList.remove('is-in', 'is-tracking');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!session && UI) UI.root.hidden = true;
  }, 240);

  if (reason === 'done' || reason === 'skip') {
    done[def.id] = true;
    setKV(DONE_KEY, { ...done }).catch(() => {});
    renderList();
  }
  if (openedSheet && isDetailOpen()) {
    const close = pick('#sheet-close');
    if (close) close.click();
  }
  if (reason === 'done') toast('引导结束，想再看可以在设置里重看', 2600);
  else if (reason === 'skip') toast('已跳过，设置里可以随时重看', 2200);
}

/**
 * 手动开始一条教程（设置页的「重看」也走这里）
 * @param {string} id 教程 id
 * @param {{force?: boolean}} opts force 为 true 时忽略「已看过」标记
 */
export function startTour(id, { force = false } = {}) {
  const def = byId(id);
  if (!def) return false;
  if (session) {
    toast('先关掉正在进行的引导', 2000);
    return false;
  }
  if (done[id] && !force) {
    toast('这条引导已经看过了，设置里点「重看」可以再播一次', 2600);
    return false;
  }
  if (def.guard === 'privacy' && !inPrivacy()) {
    toast('隐私空间的引导需要在空间里启动', 2400);
    return false;
  }
  if (id === 'reader' && !readerOpen()) {
    toast('先打开一本漫画，再看阅读器引导', 2600);
    return false;
  }
  if (id === 'detail' && !pick('#grid .book[data-id]') && !pick('#shelf .spine[data-id]')) {
    toast('书架还没有书，先导入一本', 2400);
    return false;
  }

  ensureDom();
  clearTimeout(autoTimer);
  session = {
    def,
    index: -1,
    want: -1,
    step: null,
    target: null,
    token: 0,
    booted: false,
    openedSheet: id === 'detail' && !isDetailOpen(),
  };
  document.body.classList.add('is-touring');
  UI.root.hidden = false;
  UI.root.classList.add('is-seed');
  UI.card.classList.remove('is-swap');
  UI.card.style.left = '-9999px';
  UI.card.style.top = '0px';
  buildDots(def.steps.length);
  resetHole();
  requestAnimationFrame(() => {
    if (UI) UI.root.classList.add('is-in');
  });
  bindSession();
  stepTo(0);
  return true;
}

/* ─────────────── 设置页列表与开关 ─────────────── */

function renderList() {
  const host = document.getElementById('tour-list');
  if (!host) return;
  const rows = TOURS.filter((t) => t.id !== 'privacy' || inPrivacy());
  const sig = rows.map((t) => t.id + ':' + (done[t.id] ? 1 : 0)).join('|');
  if (host.dataset.tourSig === sig) return;
  host.dataset.tourSig = sig;
  host.classList.add('tour-list');
  host.innerHTML = rows.map((t) => `
    <div class="tour-row" data-tour="${t.id}">
      <span class="tour-row-txt">
        <b>${esc(t.title)}</b>
        <i>${esc(t.desc)}</i>
      </span>
      <span class="tour-row-state">${done[t.id] ? '已看过' : '未看'}</span>
      <button class="tour-row-btn" type="button" data-tour-run="${t.id}">重看</button>
    </div>`).join('');
}

function syncSwitch() {
  const el = document.getElementById('pref-tour-enabled');
  if (!el) return;
  if ('checked' in el) el.checked = enabled;
  el.setAttribute('aria-checked', enabled ? 'true' : 'false');
}

async function setEnabled(next) {
  enabled = !!next;
  syncSwitch();
  await setKV(ENABLED_KEY, enabled).catch(() => {});
  if (!enabled && session) endTour('skip');
}

function scheduleAuto(view) {
  clearTimeout(autoTimer);
  if (!enabled || !view) return;
  const first = inPrivacy() && view === 'library' ? 'privacy' : view;
  if (first === 'reader' || !byId(first) || done[first]) return;
  autoTimer = setTimeout(() => {
    if (!enabled || session || activeView() !== view) return;
    if (isModalOpen()) return;
    const id = inPrivacy() && view === 'library' ? 'privacy' : view;
    if (id === 'reader' || !byId(id) || done[id]) return;
    startTour(id);
  }, AUTO_DELAY);
}

async function loadState() {
  const [storedDone, storedEnabled] = await Promise.all([
    getKV(DONE_KEY, {}).catch(() => ({})),
    getKV(ENABLED_KEY, true).catch(() => true),
  ]);
  done = storedDone && typeof storedDone === 'object' && !Array.isArray(storedDone) ? storedDone : {};
  enabled = storedEnabled !== false;
}

function bindGlobal() {
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('#tour-list [data-tour-run]') : null;
    if (!btn) return;
    startTour(btn.dataset.tourRun, { force: true });
  });
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (!input || input.id !== 'pref-tour-enabled') return;
    if ('checked' in input) setEnabled(input.checked);
  });
  window.addEventListener('manbox:view', (e) => {
    const view = (e.detail && e.detail.view) || activeView();
    // 用户自己切走页面时立刻收起引导，避免遮罩一直挡着新页面（教程内部的切页有 500ms 保护）
    if (session && Date.now() - (session.navGuard || 0) > 800) endTour('skip');
    renderList();
    scheduleAuto(view);
  });
  // 打开阅读器等全屏层时收起引导，别让遮罩压在上面
  new MutationObserver(() => {
    if (session && document.body.classList.contains('reader-open')) endTour('skip');
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('manbox:lang', renderList);
  window.addEventListener('manbox:library-changed', renderList);
}

/** 启动时调用：读状态、接管设置页的列表与开关、按切页自动引导 */
export async function initTours() {
  if (!inited) {
    inited = true;
    await loadState();
    bindGlobal();
  }
  syncSwitch();
  renderList();
  scheduleAuto(activeView());
}
