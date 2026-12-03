import { createHash } from 'node:crypto';

const maxEach = 4 * 1024 * 1024;
const invalid = message => Object.assign(new Error(message), { status: 400 });
function mime(bytes) {
  if (bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP') return 'image/webp';
}

export function imageStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS job_images (
    jobId TEXT NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
    type TEXT NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY(jobId,position)
  )`);
  const meta = db.prepare('SELECT id,name,type,size FROM job_images WHERE jobId=? ORDER BY position');
  const all = db.prepare('SELECT * FROM job_images WHERE jobId=? ORDER BY position');
  const one = db.prepare('SELECT id,name,type,size,bytes FROM job_images WHERE jobId=? AND id=? LIMIT 1');
  const insert = db.prepare('INSERT INTO job_images(jobId,position,id,name,type,size,bytes) VALUES (?,?,?,?,?,?,?)');
  return {
    list: jobId => meta.all(jobId),
    read: (jobId, id) => one.get(jobId,id),
    load: jobId => all.all(jobId).map(row => ({...row,bytes:Buffer.from(row.bytes)})),
    parse(jobId, input) {
      if (!Array.isArray(input) || input.length > 4) throw invalid('每条计划最多添加 4 张图片。');
      let total = 0;
      return input.map(item => {
        let row;
        if (typeof item?.id === 'string') {
          const saved = one.get(jobId,item.id);
          if (!saved) throw invalid('原图片已改变，请重新打开计划。');
          row = {...saved, name:typeof item.name === 'string' && item.name.trim() ? item.name.slice(0,180) : saved.name};
        } else {
          if (typeof item?.data !== 'string' || !item.data.length || item.data.length > Math.ceil(maxEach/3)*4)
            throw invalid('每张图片最大 4 MiB。');
          const bytes = Buffer.from(item.data,'base64');
          const type = mime(bytes);
          if (!type || bytes.length > maxEach || bytes.toString('base64') !== item.data)
            throw invalid('请选择有效的 PNG、JPEG 或 WebP 图片，每张最大 4 MiB。');
          const id = createHash('sha256').update(bytes).digest('hex');
          const name = (typeof item.name === 'string' && item.name.trim() || '图片').slice(0,180);
          row = {id,name,type,size:bytes.length,bytes};
        }
        total += row.size;
        if (total > 8*1024*1024) throw invalid('每条计划的图片总计最大 8 MiB。');
        return row;
      });
    },
    replace(jobId, images) {
      db.prepare('DELETE FROM job_images WHERE jobId=?').run(jobId);
      images.forEach((im,index) => insert.run(jobId,index,im.id,im.name,im.type,im.size,im.bytes));
    }
  };
}
