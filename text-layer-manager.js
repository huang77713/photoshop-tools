/* Text Layer Manager: selection and unified text replacement */
module.exports = function initTextLayerManager(root) {
  "use strict";
  const ps = require("photoshop");
  const {app, action, core, constants} = ps;
  const $ = id => root.querySelector("#" + id);
  // v2: div segmented controls instead of sp-dropdown; modes same / lines / seq / find.
  const state={scope:"selection",mode:"same",wrap:"manual",fit:"keep",order:"layers",rename:false};
  const PREFS_KEY="textLayerManager.v2.prefs";
  const PREF_INPUTS=["tlmTemplate","tlmStart","tlmStep","tlmPad"];
  const LANGS=["en", "zh-CN", "zh-TW", "ja", "ko", "th", "vi", "id", "ms", "hi", "es", "pt", "fr", "de", "ru", "ar", "tr"];
  let langIndex=0;
  function loadPrefs(){try{const v=JSON.parse(localStorage.getItem(PREFS_KEY)||"{}");Object.keys(state).forEach(k=>{if(v[k]!==undefined&&typeof v[k]===typeof state[k])state[k]=v[k];});
    PREF_INPUTS.forEach(id=>{if(typeof v[id]==="string")$(id).value=v[id];});
    if(Number.isInteger(v.langIndex)&&v.langIndex>=0&&v.langIndex<LANGS.length){langIndex=v.langIndex;try{$("tlmLang").selectedIndex=langIndex;}catch(_){}}}catch(_){}}
  function savePrefs(){try{const v=Object.assign({},state);PREF_INPUTS.forEach(id=>v[id]=$(id).value);v.langIndex=langIndex;localStorage.setItem(PREFS_KEY,JSON.stringify(v));}catch(_){}}
  function normalizedText() {
    // Photoshop textKey uses CR for hard line breaks.
    const value=String($("tlmReplacement").value || "").replace(/\r\n|\n|\r/g,"\r");
    return state.wrap==="single" ? value.replace(/\r/g," ") : value;
  }
  let busy = false;
  const clone = x => JSON.parse(JSON.stringify(x));

  function status(message, kind) {
    $("tlmStatus").textContent = message;
    $("tlmStatus").className = "tlm-status" + (kind ? " " + kind : "");
  }
  function doc() {
    if (!app.activeDocument) throw Error("请先打开 PSD 文档");
    return app.activeDocument;
  }
  function textLayer(layer) {
    const kind = String(layer && layer.kind || "").toLowerCase();
    return !!layer && (layer.kind === constants.LayerKind.TEXT || kind === "text" || kind === "3");
  }
  function groupLayer(layer) {
    return !!layer && !!layer.layers && typeof layer.layers.length === "number";
  }
  function walk(layers, out) {
    for (const layer of layers) {
      out.push(layer);
      if (groupLayer(layer)) walk(Array.from(layer.layers), out);
    }
    return out;
  }
  function layersInScope(scope) {
    const d = doc();
    if (scope !== "visible") {
      return walk(Array.from(scope === "all" ? d.layers : d.activeLayers), []);
    }
    // Effective visibility includes hidden parent groups. Do not traverse a
    // hidden group as a visible container, even if children have eye icons on.
    const shown = [];
    function visit(layers, parentsVisible) {
      for (const layer of layers) {
        const visible = parentsVisible && layer.visible === true;
        if (!visible) continue;
        shown.push(layer);
        if (groupLayer(layer)) visit(Array.from(layer.layers), visible);
      }
    }
    visit(Array.from(d.layers), true);
    return shown;
  }
  function unique(layers) {
    const ids = new Set();
    return layers.filter(layer => {
      if (ids.has(layer.id)) return false;
      ids.add(layer.id); return true;
    });
  }
  function selectedTexts() {
    return unique(Array.from(doc().activeLayers || []).filter(textLayer));
  }
  function sameIds(a, b) {
    const aa = Array.from(a).map(Number).sort((x,y)=>x-y);
    const bb = Array.from(b).map(Number).sort((x,y)=>x-y);
    return aa.length === bb.length && aa.every((v,i)=>v===bb[i]);
  }
  async function batch(command) {
    const result = await action.batchPlay([command], {});
    if (!result || !result[0]) throw Error("Photoshop 未返回结果");
    if (result[0]._obj === "error") throw Error(result[0].message || "Photoshop 操作失败");
    return result[0];
  }
  async function selectIds(ids) {
    if (!ids.length) throw Error("此范围内没有文字图层");
    await core.executeAsModal(async () => {
      for (let i = 0; i < ids.length; i++) {
        const cmd = {_obj:"select", _target:[{_ref:"layer",_id:ids[i]}],makeVisible:false};
        if (i) cmd.selectionModifier={_enum:"selectionModifierType",_value:"addToSelection"};
        await batch(cmd);
      }
    }, {commandName:"选中文字图层"});
    const selected = doc().activeLayers.map(l=>l.id);
    if (!sameIds(ids,selected)) throw Error("选中状态与目标不一致：目标 "+ids.length+" 个，实际 "+selected.length+" 个");
  }
  async function readDescriptor(id) {
    const raw = await batch({_obj:"get",_target:[{_ref:"layer",_id:id}]});
    let text = raw.textKey;
    if (!text || typeof text !== "object" || !Array.isArray(text.textStyleRange)) {
      const response = await batch({_obj:"get",_target:[{_property:"textKey"},{_ref:"layer",_id:id}]});
      text = response.textKey;
    }
    if (!text || typeof text.textKey !== "string" ||
        !Array.isArray(text.textStyleRange) || !text.textStyleRange.length ||
        !Array.isArray(text.paragraphStyleRange) || !text.paragraphStyleRange.length)
      throw Error("无法读取完整文字样式，已停止以防止破坏排版");
    return {raw,text};
  }
  function equal(a,b) { return JSON.stringify(a)===JSON.stringify(b); }
  // Numeric-tolerant descriptor comparison, including Photoshop text transforms.
  function almostEqual(a,b,tolerance) {
    if (typeof a === "number" && typeof b === "number")
      return Math.abs(a-b) <= tolerance;
    if (a===b) return true;
    if (!a || !b || typeof a !== typeof b) return false;
    if (typeof a!=="object") return false;
    const ak=Object.keys(a).sort(),bk=Object.keys(b).sort();
    return ak.length===bk.length && ak.every((key,i)=>
      key===bk[i] && almostEqual(a[key],b[key],tolerance));
  }
  function px(n) {
    if(typeof n==="number")return n;
    if(n && typeof n==="object") {
      if(n._value!==undefined)return Number(n._value);
      if(n.value!==undefined)return Number(n.value);
      if(n.asPixels!==undefined)return Number(n.asPixels);
    }
    return Number(n);
  }
  function warningsFor(job,actual) {
    const warnings=[];
    if ((job.after.textShape||[]).some(x=>x.textType && (x.textType._value==="box" || x.textType==="box")))
      warnings.push(job.name+"：段落文字框请确认是否溢出");
    const b=actual.raw.boundsNoEffects || actual.raw.bounds;
    if(b) {
      const width=px(doc().width), height=px(doc().height);
      if([px(b.left),px(b.top),px(b.right),px(b.bottom),width,height].every(Number.isFinite) &&
        (px(b.left)<-0.5 || px(b.top)<-0.5 || px(b.right)>width+0.5 || px(b.bottom)>height+0.5))
        warnings.push(job.name+"：文字可能超出画布");
    }
    return warnings;
  }
  function checkEditable(layer) {
    if (layer.locked === true || layer.allLocked === true)
      throw Error(layer.name+"：图层已锁定，请先解锁");
  }
  function styleAt(ranges,position,kind) {
    if (!Array.isArray(ranges) || !ranges.length) return null;
    const range=ranges.find(x=>x.from<=position && x.to>position) || ranges[0];
    return range && range[kind] || null;
  }
  const VISIBLE_STYLE_KEYS=[
    "fontPostScriptName","fontName","fontStyleName","size","impliedFontSize",
    "color","tracking","kerning","horizontalScale","verticalScale",
    "baselineShift","fauxBold","fauxItalic","underline","strikethrough",
    "capitalization","leading","autoLeading","ligature","baseline"
  ];
  function equivalentVisibleStyle(before,after) {
    if(!before || !after)return false;
    // Photoshop frequently inserts/removes implicit descriptor defaults.
    // Compare explicitly shared visual properties; don't reject a successful
    // text edit solely because Adobe normalized nonvisual metadata.
    for(const key of VISIBLE_STYLE_KEYS){
      if(Object.prototype.hasOwnProperty.call(before,key) &&
         Object.prototype.hasOwnProperty.call(after,key) &&
         !almostEqual(before[key],after[key],0.02)) return false;
    }
    return true;
  }
  // Keys that differ between the planned and the written style (shared keys only).
  function changedStyleKeys(before,after) {
    if(!before||!after)return ["style"];
    return VISIBLE_STYLE_KEYS.filter(key=>Object.prototype.hasOwnProperty.call(before,key)&&
      Object.prototype.hasOwnProperty.call(after,key)&&!almostEqual(before[key],after[key],0.02));
  }
  // Only the font changed: Photoshop substitutes a font when the original one has no glyphs
  // for the new characters (e.g. Japanese into a Latin font). Size, colour etc. must match.
  const FONT_KEYS=["fontPostScriptName","fontName","fontStyleName"];
  const KEY_LABEL={fontPostScriptName:"字体",fontName:"字体",fontStyleName:"字体",size:"字号",impliedFontSize:"字号",color:"颜色",tracking:"字距",leading:"行距",autoLeading:"行距",horizontalScale:"水平缩放",verticalScale:"垂直缩放",baselineShift:"基线偏移"};
  function verifyDescriptor(job,actual) {
    const notes=[];
    if(actual.text.textKey !== job.newText)
      throw Error(job.name+"：文字内容未写入成功");
    const beforeStyles=job.before.textStyleRange || [];
    const afterStyles=actual.text.textStyleRange || [];
    const beforeParagraph=job.before.paragraphStyleRange || [];
    const afterParagraph=actual.text.paragraphStyleRange || [];
    if(!afterStyles.length || !afterParagraph.length)
      throw Error(job.name+"：Photoshop 未返回有效文字样式");
    // For complete replacement compare the source's first visible style.
    // For partial replacement, compare preserved style samples by output span.
    const newLength=job.newText.length;
    const samples=[0];
    for(const range of job.after.textStyleRange || [])samples.push(range.from);
    for(const p of samples){
      if(newLength && p>=newLength)continue;
      const expected=styleAt(job.after.textStyleRange,p,"textStyle");
      const observed=styleAt(afterStyles,p,"textStyle");
      if(!equivalentVisibleStyle(expected,observed)){
        const keys=changedStyleKeys(expected,observed);
        if(keys.length&&keys.every(k=>FONT_KEYS.includes(k))){
          const name=observed&&(observed.fontName||observed.fontPostScriptName)||"其他字体";
          notes.push(job.name+"：原字体没有这些字，Photoshop 自动换成了「"+name+"」");
          continue;
        }
        const labels=[...new Set(keys.map(k=>KEY_LABEL[k]||k))];
        throw Error(job.name+"：替换后"+(labels.length?labels.join("、"):"文字样式")+"发生变化，已全部还原");
      }
    }
    const paraKeys=["align","justification","firstLineIndent","startIndent","endIndent",
      "spaceBefore","spaceAfter","hyphenate","direction"];
    for(const p of [0,...(job.after.paragraphStyleRange||[]).map(x=>x.from)]){
      if(newLength && p>=newLength)continue;
      const expected=styleAt(job.after.paragraphStyleRange,p,"paragraphStyle");
      const observed=styleAt(afterParagraph,p,"paragraphStyle");
      if(!expected||!observed)throw Error(job.name+"：段落样式读取失败");
      for(const key of paraKeys) {
        if(Object.prototype.hasOwnProperty.call(expected,key)&&
           Object.prototype.hasOwnProperty.call(observed,key)&&
           !almostEqual(expected[key],observed[key],0.02))
          throw Error(job.name+"：段落排版发生变化");
      }
    }
    if(!almostEqual(job.before.textShape,actual.text.textShape,0.02))
      throw Error(job.name+"：文字框形状或变换发生变化");
    if(!almostEqual(job.raw.layerEffects,actual.raw.layerEffects,0.02))
      throw Error(job.name+"：图层效果发生变化");
    if(actual.raw.name!==job.expectedName)
      throw Error(job.name+"：图层名称意外变化");
    return notes;
  }
  function sourceEdits(old,finds,inserts) {
    if(!finds.some(Boolean))throw Error("请至少填写一组查找内容");
    // Preserve the source implementation's sequential comma-pair behavior.
    const units=old.split("").map((ch,origin)=>({ch,origin}));
    for(let i=0;i<finds.length;i++) {
      const needle=finds[i],insert=inserts[i];
      if(!needle)continue;
      const value=units.map(x=>x.ch).join("");
      const out=[];let cursor=0,at;
      while((at=value.indexOf(needle,cursor))!==-1) {
        out.push(...units.slice(cursor,at));
        out.push(...insert.split("").map(ch=>({ch,origin:null})));
        cursor=at+needle.length;
        if(out.length>30000)throw Error("文案超过30000字符");
      }
      out.push(...units.slice(cursor));
      if(out.length>30000)throw Error("文案超过30000字符");
      units.splice(0,units.length,...out);
    }
    const edits=[];let cursor=0,insert="";
    for(const item of units) {
      if(item.origin===null){insert+=item.ch;continue;}
      if(insert||item.origin>cursor)edits.push({start:cursor,end:item.origin,insert});
      insert="";cursor=item.origin+1;
    }
    if(insert||cursor<old.length)edits.push({start:cursor,end:old.length,insert});
    return edits;
  }
  // Builds jobs for the current targets. newTextFor(text,index) returns the new full
  // text (full replacement modes) or null to leave the layer unchanged.
  async function prepareJobs() {
    const d=doc(), targets=collectTargets();
    if(!targets.length)throw Error("此范围内没有文字图层");
    const mode=state.mode, full=mode!=="find";
    const plan=planInputs();
    const jobs=[];
    for(let i=0;i<targets.length;i++) {
      const layer=targets[i];
      checkEditable(layer);
      const {raw,text}=await readDescriptor(layer.id);
      let edits;
      if(full){
        const value=plan.textFor(i);
        if(value===null)continue;
        edits=[{start:0,end:text.textKey.length,insert:value}];
      }else edits=sourceEdits(text.textKey,plan.finds,plan.inserts);
      const change=planText(text,edits);
      if(change) {
        const originalWidth=(full&&state.fit==="shrink")?await measuredWidth(layer.id,raw):NaN;
        const expectedName=state.rename?layerNameFor(change.newText):raw.name;
        jobs.push({id:layer.id,name:layer.name,raw,originalWidth,expectedName,...change});
      }
    }
    return {mode,fitMode:full?state.fit:"keep",docId:d.id,targetIds:targets.map(x=>x.id),jobs,skipped:targets.length-jobs.length};
  }
  function layerNameFor(text){
    const name=String(text).replace(/[\r\n]+/g," ").trim().slice(0,80);
    return name||"文字";
  }
  function widthFromBounds(b) {
    if(!b)return NaN;
    const width=px(b.right)-px(b.left);
    return Number.isFinite(width)&&width>0?width:NaN;
  }
  function boundsWidth(raw) {
    if(!raw)return NaN;
    for(const b of [raw.boundsNoEffects,raw.bounds]) {
      const width=widthFromBounds(b);
      if(Number.isFinite(width))return width;
    }
    return NaN;
  }
  async function measuredWidth(id,cached) {
    let width=boundsWidth(cached);
    if(Number.isFinite(width))return width;
    // Some Photoshop versions omit layer bounds in the full layer descriptor.
    for(const key of ["boundsNoEffects","bounds"]) {
      try {
        const response=await batch({_obj:"get",_target:[
          {_property:key},{_ref:"layer",_id:id}]});
        width=widthFromBounds(response[key]);
        if(Number.isFinite(width))return width;
      }catch(error) {
        console.warn("[Text Layer Manager] Bounds property unavailable:",key,error);
      }
    }
    // Photoshop DOM bounds can be available even when action descriptors omit them.
    function findLayer(layers) {
      for(const layer of layers) {
        if(layer.id===id)return layer;
        if(groupLayer(layer)) {
          const inside=findLayer(layer.layers);
          if(inside)return inside;
        }
      }
      return null;
    }
    const layer=findLayer(doc().layers);
    if(layer) {
      for(const key of ["boundsNoEffects","bounds"]) {
        try {
          width=widthFromBounds(layer[key]);
          if(Number.isFinite(width))return width;
        }catch(error) {
          console.warn("[Text Layer Manager] DOM bounds unavailable:",key,error);
        }
      }
    }
    return NaN;
  }
  function scaleUnit(value,factor) {
    if(typeof value==="number")return value*factor;
    if(value && typeof value==="object") {
      const obj=clone(value);
      if(Number.isFinite(obj._value))obj._value*=factor;
      else if(Number.isFinite(obj.value))obj.value*=factor;
      else return null;
      return obj;
    }
    return null;
  }
  function scaledTextDescriptor(base,factor) {
    const result=clone(base);
    let count=0;
    for(const range of result.textStyleRange || []) {
      const style=range.textStyle;
      if(!style)continue;
      if(style.size!==undefined) {
        const scaled=scaleUnit(style.size,factor);
        if(scaled!==null){style.size=scaled;count++;}
      }
      if(style.impliedFontSize!==undefined) {
        const scaled=scaleUnit(style.impliedFontSize,factor);
        if(scaled!==null)style.impliedFontSize=scaled;
      }
    }
    return count?result:null;
  }
  async function applyTextDescriptor(id,after) {
    await batch({_obj:"set",_target:[{_ref:"textLayer",_id:id}],
      to:{...clone(after),_obj:"textLayer"}});
  }
  async function restoreLayerName(job) {
    const written=await readDescriptor(job.id);
    if(written.raw.name!==job.expectedName) {
      await batch({_obj:"set",_target:[{_ref:"layer",_id:job.id}],
        to:{_obj:"layer",name:job.expectedName}});
    }
  }
  async function fitLongText(job,initial,context,warnings) {
    const originalWidth=job.originalWidth;
    if(!Number.isFinite(originalWidth)) {
      warnings.push(job.name+"：无法读取原始宽度，未自动缩小");
      return initial;
    }
    let result=initial;
    const baseDescriptor=clone(job.after);
    let ratio=1;
    const minRatio=0.5;
    for(let attempt=0;attempt<6;attempt++) {
      if(context.isCancelled)throw Error("用户取消操作");
      const width=await measuredWidth(job.id,result.raw);
      if(!Number.isFinite(width)){
        warnings.push(job.name+"：无法测量修改后宽度");
        return result;
      }
      if(width<=originalWidth+0.5)return result;
      const nextRatio=Math.max(minRatio,ratio*Math.min(0.96,(originalWidth/width)*0.985));
      if(nextRatio>=ratio-0.0001)break;
      const next=scaledTextDescriptor(baseDescriptor,nextRatio);
      if(!next){
        warnings.push(job.name+"：字号描述不可编辑，未能自动缩小");
        return result;
      }
      job.after=next;
      await applyTextDescriptor(job.id,next);
      await restoreLayerName(job);
      result=await readDescriptor(job.id);
      ratio=nextRatio;
      if(ratio<=minRatio+0.0001)break;
    }
    if((await measuredWidth(job.id,result.raw))>originalWidth+0.5)
      warnings.push(job.name+"：缩至原字号50%后仍超宽，请手动检查");
    return result;
  }
  async function runJobs(prepared) {
    if(doc().id!==prepared.docId ||
      !sameIds(prepared.targetIds,collectTargets().map(l=>l.id)))
      throw Error("文档或目标图层发生变化，请重新操作");
    if(!prepared.jobs.length)return {count:0,warnings:[]};
    const jobs=prepared.jobs;
    const warnings=[];
    // History suspension protects against partial edits: any failed check or
    // cancellation rolls back the entire batch instead of leaving half-edited PSD.
    await core.executeAsModal(async context=>{
      const hc=context.hostControl;
      const suspension=await hc.suspendHistory({documentID:prepared.docId,name:"批量文字管理"});
      let commit=false;
      try {
        for(const job of jobs) {
          if(context.isCancelled)throw Error("用户取消操作");
          const current=await readDescriptor(job.id);
          if(!almostEqual(current.text,job.before,0.001) ||
             !almostEqual(current.raw.layerEffects,job.raw.layerEffects,0.02))
            throw Error(job.name+"：内容或样式已发生变化，请重新检查");
        }
        for(let i=0;i<jobs.length;i++) {
          if(context.isCancelled)throw Error("用户取消操作");
          const job=jobs[i];
          await applyTextDescriptor(job.id,job.after);
          await restoreLayerName(job);
          let actual=await readDescriptor(job.id);
          if(prepared.fitMode==="shrink") {
            actual=await fitLongText(job,actual,context,warnings);
          }
          warnings.push(...verifyDescriptor(job,actual));
          warnings.push(...warningsFor(job,actual));
          status("正在修改 "+(i+1)+"/"+jobs.length+"："+job.name);
          if(context.reportProgress)
            context.reportProgress({value:(i+1)/jobs.length,commandName:"批量文字管理"});
        }
        commit=true;
      }finally {
        // On error or cancellation, explicitly rollback all written layers.
        await hc.resumeHistory(suspension,commit);
      }
    },{commandName:"批量文字管理"});
    return {count:jobs.length,warnings};
  }


  /* Same edit and style range mapping approach as the supplied find-replace-text.js */
  function applyEdits(old,edits) {
    let result="",cursor=0;
    for(const e of edits) {
      if(e.start<cursor||e.end<e.start||e.end>old.length) throw Error("文字编辑位置无效");
      result+=old.slice(cursor,e.start)+e.insert;
      cursor=e.end;
    }
    return result+old.slice(cursor);
  }
  function mapRanges(old,edits,ranges,kind,newLength) {
    if (!Array.isArray(ranges)||!ranges.length) return ranges;
    if (!ranges.every(x=>Number.isInteger(x.from)&&Number.isInteger(x.to)&&x.from<=x.to))
      throw Error("不支持的 Photoshop "+kind+" 样式区间");
    const max=old.length;
    if (ranges.some(x=>x.from<0||x.from>max+1||x.to>max+1)) throw Error("文字样式区间超出内容长度");
    const ordered=ranges.every((r,i)=>!i||r.from>=ranges[i-1].to);
    let rangeIndex=0;
    const covered=Array.from({length:Math.max(1,max)},(_,pos)=>{
      if (ordered) {
        while(rangeIndex<ranges.length&&ranges[rangeIndex].to<=pos&&ranges[rangeIndex].from!==pos)rangeIndex++;
        let index=rangeIndex;
        while(index<ranges.length&&ranges[index].from<=pos){
          if(ranges[index].to>pos)return index;
          index++;
        }
        return rangeIndex<ranges.length&&ranges[rangeIndex].from===pos?rangeIndex:-1;
      }
      const which=ranges.findIndex(r=>r.from<=pos&&r.to>pos);
      return which>=0?which:ranges.findIndex(r=>r.from===pos);
    });
    if(covered.some(i=>i<0))throw Error("文字样式存在无法映射的区间");
    const mapped=[];let cursor=0;
    for(const e of edits){
      while(cursor<e.start)mapped.push(covered[cursor++]);
      const sourceIndex=covered[Math.min(e.start,covered.length-1)];
      for(let n=0;n<e.insert.length;n++)mapped.push(sourceIndex);
      cursor=e.end;
    }
    while(cursor<max)mapped.push(covered[cursor++]);
    if(mapped.length!==newLength)throw Error("文字样式映射长度不一致");
    if(!mapped.length){const first=clone(ranges[0]);first.from=0;first.to=0;return [first];}
    const next=[];
    for(let i=0;i<mapped.length;i++){
      const s=ranges[mapped[i]];
      if(next.length&&equal(next[next.length-1][kind],s[kind]))next[next.length-1].to=i+1;
      else{const item=clone(s);item.from=i;item.to=i+1;next.push(item);}
    }
    if(ranges[ranges.length-1].to===max+1)next[next.length-1].to++;
    return next;
  }
  function planText(descriptor,edits) {
    const old=descriptor.textKey, newText=applyEdits(old,edits);
    if(newText===old)return null;
    if(newText.length>30000)throw Error("单个文字层超过30000字符");
    const after=clone(descriptor);after.textKey=newText;
    for(const [name,kind] of [["textStyleRange","textStyle"],["paragraphStyleRange","paragraphStyle"]])
      after[name]=mapRanges(old,edits,after[name],kind,newText.length);
    return {before:descriptor,after,old,newText};
  }
  /* ---------- v2 targets, preview and controls ---------- */
  function comparePath(a,b){for(let i=0;i<Math.min(a.length,b.length);i++)if(a[i]!==b[i])return a[i]-b[i];return a.length-b.length;}
  function layerPath(layer){
    const d=doc(),path=[];let cur=layer;
    while(cur&&cur.id!==d.id){
      const parent=cur.parent,sib=Array.from(parent&&parent.id!==d.id?parent.layers:d.layers);
      path.unshift(sib.findIndex(x=>x.id===cur.id));
      if(!parent||parent.id===d.id)break;cur=parent;
    }
    return path;
  }
  function layerBox(layer){
    try{const b=layer.boundsNoEffects||layer.bounds;const l=px(b.left),t=px(b.top),r=px(b.right),bt=px(b.bottom);
      if([l,t,r,bt].every(Number.isFinite))return {l,t,w:r-l,h:bt-t};}catch(_){}
    return {l:0,t:0,w:0,h:0};
  }
  // Text layers in the chosen scope, in fill order (layer panel top→bottom, or canvas
  // position: rows top→bottom, each row left→right).
  function collectTargets(){
    const list=unique(layersInScope(state.scope).filter(textLayer));
    if(state.order==="canvas"){
      const items=list.map(l=>({l,b:layerBox(l)}));
      const avgH=items.reduce((a,x)=>a+x.b.h,0)/Math.max(1,items.length)||1;
      items.sort((a,b)=>(a.b.t+a.b.h/2)-(b.b.t+b.b.h/2));
      const rows=[];
      for(const it of items){
        const cy=it.b.t+it.b.h/2,row=rows[rows.length-1];
        if(row&&cy-row.cy<=avgH*0.5)row.items.push(it);else rows.push({cy,items:[it]});
      }
      return rows.flatMap(r=>r.items.sort((a,b)=>a.b.l-b.b.l)).map(x=>x.l);
    }
    return list.map(l=>({l,p:layerPath(l)})).sort((a,b)=>comparePath(a.p,b.p)).map(x=>x.l);
  }
  function int(id,fallback){const v=parseInt(String($(id).value).trim(),10);return Number.isFinite(v)?v:fallback;}
  // Mode inputs → how to get each layer's new text.
  function planInputs(){
    if(state.mode==="same"){
      const value=normalizedText();
      if(!value.length)throw Error("请输入新的文字内容");
      return {textFor:()=>value};
    }
    if(state.mode==="lines"){
      const lines=String($("tlmLines").value||"").split(/\r\n|\n|\r/);
      if(!lines.some(x=>x.trim()))throw Error("请在输入框里每行写一段文字");
      return {textFor:i=>i<lines.length&&lines[i].trim()?lines[i].replace(/\\n/g,"\r"):null,lines};
    }
    if(state.mode==="seq"){
      const tpl=String($("tlmTemplate").value||"");
      if(tpl.indexOf("{n}")<0)throw Error("模板里需要包含 {n}");
      const start=int("tlmStart",1),step=int("tlmStep",1),pad=Math.max(0,Math.min(10,int("tlmPad",0)));
      return {textFor:i=>{const n=start+i*step;const t=(n<0?"-":"")+String(Math.abs(n)).padStart(pad,"0");return tpl.split("{n}").join(t).replace(/\\n/g,"\r");}};
    }
    const pairs=findPairs();
    return {finds:pairs.map(p=>p[0]),inserts:pairs.map(p=>p[1])};
  }
  function findPairs(){
    return Array.from(root.querySelectorAll("#tlmFindRows .tlm-find-row")).map(r=>[r.querySelector(".tlm-find").value,r.querySelector(".tlm-replace").value]).filter(p=>p[0].length);
  }
  let targets=[],texts=new Map(),refreshing=false,refreshAgain=false;
  async function readTexts(list){
    const out=new Map();
    if(!list.length)return out;
    const cmds=list.map(l=>({_obj:"get",_target:[{_property:"textKey"},{_ref:"layer",_id:l.id}]}));
    try{
      const res=await action.batchPlay(cmds,{});
      res.forEach((r,i)=>{const t=r&&r.textKey;if(t&&typeof t.textKey==="string")out.set(list[i].id,t.textKey);});
    }catch(e){console.warn("[Text Layer Manager] read texts",e);}
    return out;
  }
  async function refresh(){
    if(refreshing){refreshAgain=true;return;}
    refreshing=true;
    try{
      do{
        refreshAgain=false;
        let list=[];
        try{list=app.activeDocument?collectTargets():[];}catch(_){list=[];}
        targets=list;texts=await readTexts(list);
      }while(refreshAgain);
    }finally{refreshing=false;}
    renderSource();renderList();
  }
  const SCOPE_TEXT={selection:"选中的图层（含组内）",visible:"所有可见图层",all:"整个文档"};
  function renderSource(){
    $("tlmSource").textContent=targets.length?targets.length+" 个文字图层":"没有文字图层";
    $("tlmSourceMeta").textContent=targets.length?"范围："+SCOPE_TEXT[state.scope]:(state.scope==="selection"?"选中文字图层或组，或换一个范围":"这个范围里没有文字图层");
  }
  function el(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
  const show=t=>String(t).replace(/\r/g," ⏎ ");
  function renderList(){
    const list=$("tlmList");list.innerHTML="";
    if(!targets.length){list.appendChild(el("div","tlm-empty","没有文字图层"));$("tlmCount").textContent="";return;}
    let plan=null,err="";
    try{plan=planInputs();}catch(e){err=e.message;}
    let changes=0;
    const limit=Math.min(targets.length,150);
    for(let i=0;i<targets.length;i++){
      const l=targets[i],old=texts.get(l.id);
      let next=null;
      if(plan&&old!==undefined){
        try{
          if(state.mode==="find")next=applyEdits(old,sourceEdits(old,plan.finds,plan.inserts));
          else next=plan.textFor(i);
        }catch(e){err=e.message;}
      }
      const changed=next!==null&&old!==undefined&&next!==old;
      if(changed)changes++;
      if(i>=limit)continue;
      const item=el("div","tlm-item"+(i===0?" tlm-item-first":"")+(changed?"":" same"));
      const line=el("div","tlm-item-line");
      line.appendChild(el("span","tlm-item-name",(i+1)+". "+l.name));
      line.appendChild(el("span","tlm-tag"+(changed?" change":""),changed?"会修改":"不变"));
      item.appendChild(line);
      item.appendChild(el("div","tlm-old",old===undefined?"（读取不到文字）":show(old)||"（空）"));
      if(changed)item.appendChild(el("div","tlm-new","→ "+show(next)));
      list.appendChild(item);
    }
    if(targets.length>limit)list.appendChild(el("div","tlm-empty","另外 "+(targets.length-limit)+" 个未列出"));
    let note="";
    if(plan&&state.mode==="lines"){
      const filled=plan.lines.filter(x=>x.trim()).length;
      if(plan.lines.length>targets.length)note=" · 多出 "+(plan.lines.length-targets.length)+" 行会被忽略";
      else if(plan.lines.length<targets.length)note=" · 后面 "+(targets.length-plan.lines.length)+" 个图层没有对应的行";
      if(!filled)note="";
    }
    $("tlmCount").textContent=targets.length+" 个 · "+(err?err:changes+" 个会修改"+note);
  }
  function active(id,val){root.querySelectorAll("#"+id+" [data-value]").forEach(b=>{const on=b.getAttribute("data-value")===val;b.classList.toggle("active",on);b.setAttribute("aria-checked",on?"true":"false");});}
  function syncUi(){
    active("tlmScope",state.scope);active("tlmMode",state.mode);active("tlmWrap",state.wrap);active("tlmFit",state.fit);active("tlmOrder",state.order);
    const m=state.mode;
    $("tlmPaneSame").style.display=m==="same"?"block":"none";
    $("tlmPaneLines").style.display=m==="lines"?"block":"none";
    $("tlmPaneSeq").style.display=m==="seq"?"block":"none";
    $("tlmPaneFind").style.display=m==="find"?"block":"none";
    $("tlmTranslateBox").style.display=m==="same"||m==="lines"?"block":"none";
    $("tlmTranslateNote").textContent=m==="same"
      ?"把上面输入框里的整段文字机器翻译（谷歌免费机翻，需联网）。确认后再点「应用修改」。"
      :"把上面输入框里的每一行分别机器翻译（谷歌免费机翻，需联网）。确认后再点「应用修改」。";
    $("tlmOrderRow").style.display=m==="lines"||m==="seq"?"flex":"none";
    $("tlmFitRow").style.display=m==="find"?"none":"flex";
    $("tlmRenameRow").setAttribute("aria-checked",state.rename?"true":"false");
  }
  function setBusy(on){busy=on;["tlmApply","tlmSelect","tlmTranslate","tlmLoadText"].forEach(id=>$(id).classList.toggle("tlm-busy",on));}
  async function guarded(task) {
    if(busy)return;
    setBusy(true);
    try {await task();}
    catch(error){console.error("[Text Layer Manager]",error);status(String(error&&error.message||error).replace(/^(Error:\s*)+/,""),"error");}
    finally {setBusy(false);}
  }
  function onActivate(e,handler){
    e.addEventListener("click",handler);
    e.addEventListener("keydown",ev=>{if(ev.key==="Enter"||(ev.key===" "&&e.tagName!=="TEXTAREA"&&e.tagName!=="INPUT")){if(ev.key===" ")ev.preventDefault();handler();}});
  }
  function renderResult(result) {
    const uniqueWarnings=[...new Set(result.warnings)];
    const note=uniqueWarnings.length
      ? "；"+uniqueWarnings.length+" 项提醒："+uniqueWarnings.slice(0,2).join("；")+
        (uniqueWarnings.length>2?"；其余 "+(uniqueWarnings.length-2)+" 项":"")
      : "；文字及样式已校验";
    status("已修改 "+result.count+" 个文字图层"+note+"。可用 Ctrl+Z 一次撤销。",uniqueWarnings.length?"":"ok");
  }
  [["tlmScope","scope"],["tlmMode","mode"],["tlmWrap","wrap"],["tlmFit","fit"],["tlmOrder","order"]].forEach(pair=>{
    root.querySelectorAll("#"+pair[0]+" [data-value]").forEach(b=>onActivate(b,()=>{
      state[pair[1]]=b.getAttribute("data-value");syncUi();savePrefs();
      if(pair[0]==="tlmScope"||pair[0]==="tlmOrder")refresh();else renderList();
    }));
  });
  onActivate($("tlmRenameRow"),()=>{state.rename=!state.rename;syncUi();savePrefs();});
  ["tlmReplacement","tlmLines","tlmTemplate","tlmStart","tlmStep","tlmPad"].forEach(id=>{
    $(id).addEventListener("input",renderList);
    $(id).addEventListener("change",savePrefs);
  });
  $("tlmLang").addEventListener("change",()=>{const i=Number($("tlmLang").selectedIndex);if(i>=0&&i<LANGS.length)langIndex=i;savePrefs();});
  function addFindRow(find,replace){
    const row=el("div","tlm-row tlm-find-row");
    const f=document.createElement("input");f.type="text";f.className="tlm-find";f.value=find||"";
    const r=document.createElement("input");r.type="text";r.className="tlm-replace";r.value=replace||"";
    const fw=el("div","tlm-field");fw.appendChild(f);
    const rw=el("div","tlm-field tlm-gap");rw.appendChild(r);
    const del=el("div","tlm-btn tlm-btn-small tlm-del","×");del.setAttribute("role","button");del.setAttribute("tabindex","0");del.title="删除这一组";
    row.appendChild(fw);row.appendChild(rw);row.appendChild(del);
    f.addEventListener("input",renderList);r.addEventListener("input",renderList);
    onActivate(del,()=>{const rows=$("tlmFindRows");if(rows.children.length>1)row.remove();else{f.value="";r.value="";}renderList();});
    $("tlmFindRows").appendChild(row);
  }
  onActivate($("tlmAddRow"),()=>{addFindRow();});
  onActivate($("tlmLoadText"),()=>{
    if(!targets.length){status("没有文字图层可读取","error");return;}
    $("tlmLines").value=targets.map(l=>String(texts.get(l.id)||"").replace(/\r/g,"\\n")).join("\n");
    renderList();status("已读取 "+targets.length+" 个图层的文字，可直接修改、复制去翻译，或用下方翻译。","ok");
  });
  onActivate($("tlmClearLines"),()=>{$("tlmLines").value="";renderList();});
  // Free Google machine translation (unofficial endpoint; manifest already allows this
  // domain). Translates the input box line by line; nothing is written to the PSD here.
  async function translateLine(text,lang){
    const url="https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl="+encodeURIComponent(lang)+"&dt=t&q="+encodeURIComponent(text);
    const res=await fetch(url);
    if(!res.ok)throw Error("翻译服务返回 "+res.status+(res.status===429?"（请求太频繁，稍后再试）":""));
    const data=await res.json();
    if(!Array.isArray(data)||!Array.isArray(data[0]))throw Error("翻译服务返回格式无法识别");
    return data[0].map(x=>x&&x[0]||"").join("");
  }
  onActivate($("tlmTranslate"),()=>guarded(async()=>{
    const lang=LANGS[langIndex]||"en";
    if(state.mode==="same"){
      const box=$("tlmReplacement"),text=String(box.value||"");
      if(!text.trim())throw Error("输入框是空的：先输入要翻译的文字");
      status("正在翻译…");
      box.value=(await translateLine(text,lang)).replace(/\r\n|\r/g,"\n");
      renderList();status("已翻译（机器翻译，请检查后再「应用修改」）。","ok");
      return;
    }
    const lines=String($("tlmLines").value||"").split(/\r\n|\n|\r/);
    const todo=lines.filter(x=>x.trim()).length;
    if(!todo)throw Error("输入框是空的：先点「读取当前文字」或自己输入");
    const out=[];let done=0;
    for(const line of lines){
      if(!line.trim()){out.push(line);continue;}
      status("正在翻译 "+(++done)+"/"+todo+"…");
      // Keep the \n line-break marker as a real line break for the translator.
      const translated=await translateLine(line.replace(/\\n/g,"\n"),lang);
      out.push(translated.replace(/\r\n|\r|\n/g,"\\n").trim());
      await new Promise(r=>setTimeout(r,120));
    }
    $("tlmLines").value=out.join("\n");
    renderList();
    status("已翻译 "+todo+" 行（机器翻译，请检查后再「应用修改」）。","ok");
  }));
  onActivate($("tlmSelect"),()=>guarded(async()=>{
    const ids=targets.map(l=>l.id);
    await selectIds(ids);
    status("已在 Photoshop 中选中 "+ids.length+" 个文字图层","ok");
  }));
  let ignoreUntil=0;
  onActivate($("tlmApply"),()=>guarded(async()=>{
    status("正在检查文字图层…");
    const prepared=await prepareJobs();
    if(!prepared.jobs.length){status("没有需要修改的图层（新旧文字相同或被跳过）。");return;}
    const result=await runJobs(prepared);
    ignoreUntil=Date.now()+800;
    await refresh();
    renderResult(result);
  }));
  // Keep the target list current when the selection or document changes.
  let timer=null;
  try{
    action.addNotificationListener(["select","make","delete","open","close"],()=>{
      if(root.style.display==="none"||busy||Date.now()<ignoreUntil)return;
      if(timer!==null)clearTimeout(timer);
      timer=setTimeout(()=>{timer=null;if(!busy&&root.style.display!=="none")refresh();},300);
    });
  }catch(e){console.warn("[Text Layer Manager] listener unavailable",e);}
  root.__textLayerManagerActivate=()=>{if(!busy)refresh();};
  loadPrefs();addFindRow();syncUi();
  refresh();
};
