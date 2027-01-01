/* 封面生成：所有入口统一用「铺满裁剪」，避免书架出现白边 */
import { getPage, getComic, putComic } from './db.js';
import { sniffVideoMime } from './vplayer.js';

export async function makeCover(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const W = 480, H = 640;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ececec';
    ctx.fillRect(0, 0, W, H);
    // 按「铺满」裁剪，不再给封面留白边
    const scale = Math.max(W / bmp.width, H / bmp.height);
    const w = bmp.width * scale;
    const h = bmp.height * scale;
    ctx.drawImage(bmp, (W - w) / 2, (H - h) / 2, w, h);
    if (bmp.close) bmp.close();
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
  } catch (e) {
    return blob;
  }
}

/* 首页被改写（去水印、替换）后重建封面 */
export async function rebuildCover(comicId) {
  const comic = await getComic(comicId);
  if (!comic) return null;
  const first = await getPage(comicId, 0).catch(() => null);
  /* 视频页做不出封面：直接清掉，免得书架里留着一块空白 */
  if (!first || (await sniffVideoMime(first))) {
    // 第一页已经删掉了，不能再留着旧封面假装这本书还有封面
    if (comic.cover) {
      comic.cover = null;
      comic.coverFit = 0;
      comic.updatedAt = Date.now();
      await putComic(comic);
    }
    return null;
  }
  comic.cover = await makeCover(first);
  comic.coverFit = 2;
  // 封面缓存按 updatedAt 区分版本，不更新时间就会一直读到旧图
  comic.updatedAt = Date.now();
  await putComic(comic);
  return comic.cover;
}
