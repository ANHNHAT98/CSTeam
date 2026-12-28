/* Đọc file kết quả test / log (.zip, .md, .txt…) ngay trên trình duyệt để AI gen nhiều ticket (trang Tạo Ticket).
   Chỉ phần chữ được gửi cho AI; ảnh/video chỉ đọc khi đính kèm vào ticket. Không gửi cả file zip lên server. */
(function(root){
  const TEXT = /\.(md|markdown|txt|log|csv|json|xml|ya?ml|sql)$/i, IMG = /\.(png|jpe?g|gif|webp|bmp)$/i, VID = /\.(webm|mp4|mov)$/i;
  const MIME = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', bmp:'image/bmp', webm:'video/webm', mp4:'video/mp4', mov:'video/quicktime' };
  const MAX_ENTRIES = 5000, MAX_TEXT_FILE = 2*1024*1024, MAX_MEDIA = 25*1024*1024, GROUP_CHARS = 60000, SHARED_CHARS = 8000;
  const base = p => p.split('/').pop(), dir = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
  const bytes = async (blob, a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer());
  function decName(u8){ // zip của macOS thường không bật cờ UTF-8 nhưng tên vẫn là UTF-8
    let s; try{ s = new TextDecoder('utf-8', {fatal:true}).decode(u8); }catch(_){ s = new TextDecoder('windows-1252').decode(u8); }
    return s.normalize('NFC').replace(/\\/g,'/').replace(/^\/+/,'');
  }
  /** Danh sách file trong zip: [{path, size, read()}]. Chỉ đọc mục lục, chưa giải nén. */
  async function listZip(file){
    const tail = await bytes(file, Math.max(0, file.size-65557), file.size); const tv = new DataView(tail.buffer);
    let e = tail.length-22; while(e>=0 && tv.getUint32(e,true)!==0x06054b50) e--;
    if(e<0) throw new Error(`"${file.name}" không phải file zip hợp lệ.`);
    const n = tv.getUint16(e+10,true), size = tv.getUint32(e+12,true), off = tv.getUint32(e+16,true);
    if(off===0xffffffff || n===0xffff) throw new Error(`"${file.name}" quá lớn (zip64), hãy chia nhỏ.`);
    if(n>MAX_ENTRIES) throw new Error(`"${file.name}" có quá nhiều file (tối đa ${MAX_ENTRIES}).`);
    const cd = await bytes(file, off, off+size); const v = new DataView(cd.buffer); const out = [];
    for(let i=0,p=0; i<n; i++){
      if(p+46>cd.length || v.getUint32(p,true)!==0x02014b50) throw new Error(`"${file.name}" bị hỏng.`);
      const flags=v.getUint16(p+8,true), method=v.getUint16(p+10,true), csize=v.getUint32(p+20,true), usize=v.getUint32(p+24,true);
      const nl=v.getUint16(p+28,true), xl=v.getUint16(p+30,true), cl=v.getUint16(p+32,true), lo=v.getUint32(p+42,true);
      const path = decName(cd.subarray(p+46, p+46+nl)); p += 46+nl+xl+cl;
      if(path.endsWith('/') || /(^|\/)(__MACOSX\/|\.|Thumbs\.db$)/.test(path)) continue;
      out.push({ path, size:usize, read: async (max)=>{
        if(flags&1) throw new Error(`"${base(path)}" có mật khẩu, không đọc được.`);
        if(usize>max) throw new Error(`"${base(path)}" quá lớn.`);
        const h = new DataView((await bytes(file, lo, lo+30)).buffer);
        const s = lo+30+h.getUint16(26,true)+h.getUint16(28,true); const raw = file.slice(s, s+csize);
        if(method===0) return new Uint8Array(await raw.arrayBuffer());
        if(method!==8) throw new Error(`"${base(path)}" dùng kiểu nén không hỗ trợ.`);
        const rd = raw.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader(); const parts=[]; let len=0;
        for(;;){ const {value,done} = await rd.read(); if(done) break; len+=value.length; if(len>max){ rd.cancel(); throw new Error(`"${base(path)}" quá lớn.`); } parts.push(value); }
        const all = new Uint8Array(len); let o=0; parts.forEach(x=>{ all.set(x,o); o+=x.length; }); return all;
      }});
    }
    return out;
  }
  const mediaOf = e => ({ name: base(e.path), path: e.path, size: e.size, video: VID.test(e.path),
    file: async ()=>new File([await e.read(MAX_MEDIA)], base(e.path), { type: MIME[e.path.split('.').pop().toLowerCase()] }) });

  /** files: File[] (.zip hoặc file chữ) → { groups:[{key, texts:[{name,text}], images, videos}], shared:[{name,text}], loose:[ảnh chưa rõ mục], skipped:[tên] } */
  async function read(files){
    const pack = { groups:[], shared:[], loose:[], skipped:[] };
    for(const f of files){
      const isZip = /\.zip$/i.test(f.name);
      let ents = isZip ? await listZip(f) : [{ path:f.name, size:f.size, read: async max=>{ if(f.size>max) throw new Error(`"${f.name}" quá lớn (tối đa 2 MB).`); return new Uint8Array(await f.arrayBuffer()); } }];
      for(;;){ const tops = new Set(ents.map(e=>e.path.includes('/') ? e.path.split('/')[0] : '')); // bỏ thư mục bọc ngoài cùng
        if(tops.size!==1 || tops.has('') || !ents.some(e=>dir(e.path).includes('/'))) break; ents = ents.map(e=>({ ...e, path:e.path.slice(e.path.indexOf('/')+1) })); }
      const textDirs = new Set(ents.filter(e=>TEXT.test(e.path)).map(e=>dir(e.path)).filter(Boolean));
      const owner = p => { for(let d=dir(p); d; d=dir(d)) if(textDirs.has(d)) return d; return p.includes('/') ? p.split('/')[0] : ''; };
      const map = new Map(); const rootTexts=[];
      const grp = k => { if(!map.has(k)) map.set(k, { key:k, texts:[], images:[], videos:[] }); return map.get(k); };
      for(const e of ents.sort((a,b)=>a.path.localeCompare(b.path,'vi',{numeric:true}))){
        const o = owner(e.path);
        if(TEXT.test(e.path)){
          let text = new TextDecoder('utf-8').decode(await e.read(MAX_TEXT_FILE)).replace(/^\uFEFF/,'').trim(); if(!text) continue;
          (o ? grp(o).texts : rootTexts).push({ name: base(e.path), text });
        } else if(IMG.test(e.path)) (o ? grp(o).images : pack.loose).push(mediaOf(e));
        else if(VID.test(e.path)) { if(o) grp(o).videos.push(mediaOf(e)); else pack.loose.push(mediaOf(e)); }
        else pack.skipped.push(base(e.path));
      }
      const list = [...map.values()].filter(g=>g.texts.length||g.images.length);
      if(list.length) pack.shared.push(...rootTexts);                                   // có thư mục từng case: file ở ngoài là ghi chú chung
      else rootTexts.forEach(t=>list.push({ key:t.name, texts:[t], images:[], videos:[] })); // không có thư mục: mỗi file là một mục
      list.forEach(g=>{ while(pack.groups.some(x=>x.key===g.key)) g.key += ' (2)'; pack.groups.push(g); });
    }
    if(!pack.groups.length) throw new Error('Không thấy nội dung đọc được. Cần file .md / .txt / .log / .csv, hoặc zip chứa các file đó.');
    return pack;
  }
  /** Chia các mục thành từng phần vừa sức cho AI. */
  function batches(groups, maxGroups){
    const out=[]; let cur=[], n=0;
    groups.forEach(g=>{ const c = Math.min(GROUP_CHARS, g.texts.reduce((s,t)=>s+t.text.length,0));
      if(cur.length && (cur.length>=maxGroups || n+c>GROUP_CHARS)){ out.push(cur); cur=[]; n=0; } cur.push(g); n+=c; });
    if(cur.length) out.push(cur); return out;
  }
  /** Nội dung gửi AI cho một phần. Trả { text, cut:[mục bị cắt bớt] }. */
  function prompt(groups, pack, note){
    const cut=[]; const L=[]; const cap=(s,m,k)=>{ if(s.length<=m) return s; cut.push(k); return s.slice(0,m)+'\n…(đã cắt bớt)'; };
    if(note) L.push('Yêu cầu thêm của người dùng: '+note,'');
    if(pack.shared.length) L.push('<ghi_chu_chung>', cap(pack.shared.map(t=>`--- ${t.name} ---\n${t.text}`).join('\n\n'), SHARED_CHARS, 'ghi chú chung'), '</ghi_chu_chung>','');
    if(pack.loose.length) L.push('Ảnh/video dùng chung: '+pack.loose.map(x=>x.name).join(', '),'');
    groups.forEach(g=>L.push(`<muc source=${JSON.stringify(g.key)}>`, 'Ảnh: '+(g.images.map(x=>x.name).join(', ')||'(không có)'), 'Video: '+(g.videos.map(x=>x.name).join(', ')||'(không có)'),
      cap(g.texts.map(t=>`--- ${t.name} ---\n${t.text}`).join('\n\n') || '(Không có mô tả bằng chữ, chỉ có ảnh)', GROUP_CHARS, g.key), '</muc>',''));
    return { text: L.join('\n').trim(), cut };
  }
  const same = (a,b) => String(a||'').normalize('NFC').trim().toLowerCase()===String(b||'').normalize('NFC').trim().toLowerCase();
  /** Ảnh của ticket: theo danh sách AI chọn, không có thì lấy mọi ảnh của mục. Video: mọi video của mục. */
  function mediaFor(o, group, pack, only){
    const want = [].concat(o.images||[]).map(x=>base(String(x))); const pool = [...(group?group.images:[]), ...pack.loose.filter(x=>!x.video)];
    let imgs = want.map(w=>pool.find(x=>same(x.name,w))).filter((x,i,a)=>x && a.indexOf(x)===i);
    if(!imgs.length && group && only) imgs = group.images.slice();
    return { images: imgs, videos: group ? group.videos.slice() : [] };
  }
  root.TicketFiles = { read, batches, prompt, mediaFor, same, isDoc: f=>/\.zip$/i.test(f.name) || TEXT.test(f.name) };
})(typeof window!=='undefined' ? window : globalThis);
