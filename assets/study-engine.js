/* Study tool engine — shared behavior for every tool.
   A tool calls StudyEngine.mount(config) with:
   {
     title, subtitle, accent, storageKey,       // identity
     modes: ["flash","write","mc"],             // subset, in display order
     sections: [ { id, name, cards:[ {q,a,orig?,changed?} ] } ]
   }
   The engine implements: mode/section pickers, all modes, missed-list summary,
   persistent history + miss patterns, corrected-answer highlighting, mobile.
   See STANDARD.md for the rules this enforces. */

window.StudyEngine = (function(){
  "use strict";

  function esc(s){ return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }
  function norm(s){ return String(s||"").toLowerCase().replace(/[^a-z0-9 ]+/g," ").replace(/\s+/g," ").trim(); }
  function shuffle(n){ var a=[]; for(var i=0;i<n;i++)a.push(i); for(var i=a.length-1;i>0;i--){ var j=Math.floor(Math.random()*(i+1)); var t=a[i];a[i]=a[j];a[j]=t; } return a; }
  function shuffleArr(arr){ var a=arr.slice(); for(var i=a.length-1;i>0;i--){ var j=Math.floor(Math.random()*(i+1)); var t=a[i];a[i]=a[j];a[j]=t; } return a; }
  function hasStore(){ return typeof window!=="undefined" && window.storage && typeof window.storage.get==="function"; }

  var MODE_LABELS = { flash:"Flashcards", write:"Write-in", mc:"Multiple choice", listen:"Listen & choose", dictate:"Listen & type", dictatemodel:"Type the sample answer", oral:"Oral practice", conj:"Random Pronoun", conjtable:"All Pronouns", build:"Letter bank" };
  function isScored(m){ return m==="mc" || m==="listen"; }   // scored as "n / total correct"
  function stripAccents(t){ return String(t||"").normalize("NFD").replace(/[\u0300-\u036f]/g,""); }
  function normSpoken(t){ return String(t||"").toLowerCase().replace(/[\u00bf?\u00a1!.,;:"\u201c\u201d()]/g," ").replace(/\s+/g," ").trim(); }

  // ---- Text-to-speech (Spanish) using the voices built into the device/browser ----
  var TTS = (function(){
    var ok = (typeof window!=="undefined") && ("speechSynthesis" in window) && (typeof SpeechSynthesisUtterance!=="undefined");
    var voices = [], listeners = [], KEY = "study-es-voice", token = 0, keep = null;
    function lc(v){ return String(v.lang||"").replace("_","-").toLowerCase(); }
    function nm(v){ return String(v.name||"").toLowerCase(); }
    // Higher = more natural. Neural/"Natural", Premium/Enhanced, Siri and Google voices sound far better than basic OS voices.
    function score(v){
      var n=nm(v), l=lc(v), sc=0;
      if(/natural|neural/.test(n)) sc+=60;
      if(/premium|enhanced|siri/.test(n)) sc+=50;
      if(/^google/.test(n)) sc+=35;
      if(/online/.test(n)) sc+=10;
      if(l==="es-mx") sc+=12; else if(l==="es-us"||l==="es-419") sc+=10; else if(l==="es-es") sc+=6;
      if(/compact|espeak|festival/.test(n)) sc-=30;
      return sc;
    }
    function isNatural(v){ return score(v)>=35; }
    function load(){
      if(!ok) return;
      var all=[]; try{ all=window.speechSynthesis.getVoices()||[]; }catch(e){}
      voices = all.filter(function(v){ return /^es/i.test(String(v.lang).replace("_","-")); })
                  .sort(function(x,y){ return score(y)-score(x); });
      listeners.forEach(function(f){ try{ f(); }catch(e){} });
    }
    if(ok){
      load();
      try{ window.speechSynthesis.addEventListener("voiceschanged", load); }catch(e){ try{ window.speechSynthesis.onvoiceschanged = load; }catch(_){} }
    }
    function saved(){ try{ return window.localStorage.getItem(KEY); }catch(e){ return null; } }
    function save(n){ try{ window.localStorage.setItem(KEY,n); }catch(e){} }
    function pick(){
      if(!voices.length) return null;
      var sv=saved(); if(sv){ for(var i=0;i<voices.length;i++){ if(voices[i].name===sv) return voices[i]; } }
      return voices[0];            // best-scoring Spanish voice
    }
    // Long utterances stall or glitch in some browsers, so speak sentence by sentence.
    function chunks(text){
      var t=String(text||"").replace(/\s+/g," ").trim();
      var parts=t.match(/[^.!?]+[.!?]*\s*/g) || [t];
      return parts.map(function(x){ return x.trim(); }).filter(Boolean);
    }
    function speak(text, slow, onend){
      if(!ok) return false;
      var my=++token, synth=window.speechSynthesis, v=pick(), parts=chunks(text);
      try{ synth.cancel(); }catch(e){}
      function sayPart(i){
        if(my!==token) return;
        if(i>=parts.length){ if(onend) onend(); return; }
        var u=new SpeechSynthesisUtterance(parts[i]);
        if(v){ u.voice=v; u.lang=v.lang; } else { u.lang="es-MX"; }
        u.rate = slow ? 0.7 : 1;
        u.pitch = 1; u.volume = 1;
        u.onend=function(){ sayPart(i+1); };
        u.onerror=function(e){ if(e && (e.error==="interrupted" || e.error==="canceled")) return; sayPart(i+1); };
        keep=u;                    // keep a reference so the browser doesn't drop it mid-sentence
        try{ synth.speak(u); }catch(e){}
      }
      // a short pause after cancel() avoids the clipped/glitchy start some browsers produce
      setTimeout(function(){ if(my!==token) return; try{ synth.resume(); }catch(e){} sayPart(0); }, 90);
      return true;
    }
    function stop(){ token++; if(ok){ try{ window.speechSynthesis.cancel(); }catch(e){} } }
    return { ok:ok, speak:speak, stop:stop, voices:function(){ return voices; }, current:pick, choose:save,
             natural:function(v){ return isNatural(v); }, onChange:function(f){ listeners.push(f); } };
  })();

  var DEFAULT_PRONOUNS = ["yo","tú","él/ella","nosotros","vosotros","ellos/ellas"];

  function mount(cfg){
    // ---- Validate against the standard (fail loud in console, not silently) ----
    var hasTracks = !!(cfg && cfg.tracks && cfg.tracks.length);
    var hasModules = !!(cfg && cfg.modules && cfg.modules.length);
    if(!cfg || (!hasTracks && !hasModules && (!cfg.sections || !cfg.sections.length))){ console.error("StudyEngine: no sections or tracks"); return; }
    var modes = (cfg.modes && cfg.modes.length) ? cfg.modes.slice() : ["flash"];
    var storageKey = cfg.storageKey || "tool";
    var accent = cfg.accent || "#c9a227";
    // strictMatch: exact string compare for write-in / conjugation (accents required).
    // When false (default), write-in uses the forgiving prose keyword heuristic.
    var strictMatch = !!cfg.strictMatch;
    // pronouns for conjugation mode (index-aligned with each card's `forms` array).
    var PRONOUNS = (cfg.pronouns && cfg.pronouns.length) ? cfg.pronouns.slice() : DEFAULT_PRONOUNS;

    // ---- Navigation model ----
    // Two-level (default): sections + modes.
    // Three-level (opt-in via cfg.tracks): Track -> Group -> Mode.
    //   cfg.tracks = [ { id, name, groups:[{id,name,cards}], modes:[...],
    //                    defaultModeFor?: fn(groupId)->modeId } ]
    var USE_TRACKS = !!(cfg.tracks && cfg.tracks.length);
    var TRACKS = USE_TRACKS ? cfg.tracks.slice() : null;

    // Two-level section choices (also used to hold the *current* track's groups).
    var SECTIONS, CHOICES, modesForMode;
    var trackId, groupId;

    if(USE_TRACKS){
      trackId = TRACKS[0].id;
      // groups/modes are resolved per current track (see refreshTrack)
    } else {
      if(hasModules){
        // Multi-module: each module is its own labeled row of topic chips (cfg.modules = [{label, allName?, sections:[{id,name,cards}]}])
        SECTIONS = []; CHOICES = [];
        cfg.modules.forEach(function(m, mi){
          var own = [];
          m.sections.forEach(function(sec){ var c = { id:"m"+mi+"-"+sec.id, name:sec.name, cards:sec.cards, mod:mi }; SECTIONS.push(c); CHOICES.push(c); own.push(c); });
          if(own.length > 1){ CHOICES.push({ id:"m"+mi+"-all", name:(m.allName || "All"), cards: own.reduce(function(a,c){ return a.concat(c.cards); }, []), mod:mi }); }
        });
      } else {
        SECTIONS = cfg.sections.slice();
        CHOICES = SECTIONS.slice();
        if(SECTIONS.length > 1){
          CHOICES.push({ id:"all", name:(cfg.allName || "Everything"), cards: SECTIONS.reduce(function(a,s){ return a.concat(s.cards); }, []) });
        }
      }
    }

    // ---- State ----
    var sectionId = USE_TRACKS ? null : CHOICES[0].id;
    var mode = USE_TRACKS ? null : modes[0];
    var order=[], pos=0, reviewed=0, missed=[], answered=false, missedForms={};

    function curTrack(){ return TRACKS.filter(function(t){ return t.id===trackId; })[0] || TRACKS[0]; }
    function trackGroups(){ return curTrack().groups; }
    function trackModes(){ return curTrack().modes; }
    // Resolve current group/mode after a track (re)selection.
    function refreshTrack(keepGroup, keepMode){
      var gs=trackGroups(), ms=trackModes();
      if(!keepGroup || !gs.some(function(g){ return g.id===groupId; })) groupId = gs[0].id;
      // group-driven default mode (e.g. irregulars -> table)
      var wantMode = null;
      var t=curTrack();
      if(!keepMode && typeof t.defaultModeFor==="function"){ wantMode = t.defaultModeFor(groupId); }
      if(wantMode && ms.indexOf(wantMode)!==-1){ mode = wantMode; }
      else if(!keepMode || ms.indexOf(mode)===-1){ mode = ms[0]; }
    }

    // ---- Build shell ----
    document.title = cfg.title + " — Study Tool";
    var root = document.getElementById("app");
    root.innerHTML =
      '<a class="back-link" href="../../index.html">&lsaquo; Study Buddy</a>'+
      '<header class="masthead">'+
        (cfg.eyebrow ? '<p class="eyebrow">'+esc(cfg.eyebrow)+'</p>' : '')+
        '<h1>'+esc(cfg.title)+'</h1>'+
        (cfg.subtitle ? '<p class="sub">'+esc(cfg.subtitle)+'</p>' : '')+
      '</header>'+
      '<div class="card" id="controlsCard">'+
        '<div class="controls-head">'+
          '<p class="section-label" style="margin:0;">'+(USE_TRACKS?'Practice, group &amp; mode':(CHOICES.length>1?(((cfg.groupLabel||hasModules)&&modes.length<2)?(hasModules?'Module &amp; topic':'Topic'):'Section &amp; mode'):'Mode'))+'</p>'+
          '<div class="controls-head-actions">'+
            '<button class="link-btn" id="viewResultsBtn">View results</button>'+
            '<button class="link-btn" id="controlsToggle" style="display:none;">Change</button>'+
          '</div>'+
        '</div>'+
        '<div id="controlsBody">'+
          (USE_TRACKS ? '<p class="section-label controls-sub">Practice</p><div class="chip-row" id="trackRow"></div>' : '')+
          (USE_TRACKS ? '<p class="section-label controls-sub" id="groupHeading">Group</p><div class="chip-row" id="sectionRow"></div>'
                      : ((CHOICES.length>1) ? (hasModules ? '<div id="sectionRow"></div>' : cfg.groupLabel ? '<div class="group-row"><span class="group-label">'+esc(cfg.groupLabel)+'</span><div class="chip-row" id="sectionRow"></div></div>' : '<p class="section-label controls-sub">Section</p><div class="chip-row" id="sectionRow"></div>') : ''))+
          (USE_TRACKS ? '<p class="section-label controls-sub" id="modeHeading">Mode</p><div class="chip-row" id="modeRow"></div>'
                      : ((modes.length>1) ? '<p class="section-label controls-sub">Mode</p><div class="chip-row" id="modeRow"></div>' : ''))+
        '</div>'+
        '<p class="controls-summary hidden" id="controlsSummary"></p>'+
      '</div>'+
      '<div id="resultsSection" class="card hidden">'+
        '<div class="controls-head"><p class="section-label" style="margin:0;">Results &amp; miss patterns</p>'+
        '<button class="link-btn" id="closeResultsBtn">&larr; Back</button></div>'+
        '<div id="resultsBody"></div>'+
      '</div>'+
      '<div class="card" id="studyCard">'+
        '<div class="stats-row"><span id="statProgress"></span><span id="statBest" class="best-badge"></span></div>'+
        '<div class="progress-track"><div class="progress-fill" id="progressFill"></div></div>'+
        '<div id="studyArea"></div>'+
      '</div>'+
      '<footer>Progress is saved on this device.</footer>';

    document.body.style.setProperty("--accent", accent);

    var elSectionRow = document.getElementById("sectionRow");
    var elModeRow = document.getElementById("modeRow");
    var elControlsBody = document.getElementById("controlsBody");
    var elControlsToggle = document.getElementById("controlsToggle");
    var elControlsSummary = document.getElementById("controlsSummary");
    var elStudyArea = document.getElementById("studyArea");
    var elStudyCard = document.getElementById("studyCard");
    var elStatProgress = document.getElementById("statProgress");
    var elStatBest = document.getElementById("statBest");
    var elProgressFill = document.getElementById("progressFill");
    var elResults = document.getElementById("resultsSection");
    var elResultsBody = document.getElementById("resultsBody");
    var elViewResults = document.getElementById("viewResultsBtn");
    var elCloseResults = document.getElementById("closeResultsBtn");

    var elTrackRow = document.getElementById("trackRow");
    var elGroupHeading = document.getElementById("groupHeading");
    var elModeHeading = document.getElementById("modeHeading");

    // ---- Chips ----
    function makeChip(row, id, label, onClick){
      var b=document.createElement("button"); b.className="chip"; b.textContent=label; b.dataset.id=String(id);
      b.onclick=onClick; row.appendChild(b); return b;
    }

    function rebuildTrackChips(){
      if(!USE_TRACKS) return;
      elSectionRow.innerHTML=""; elModeRow.innerHTML="";
      trackGroups().forEach(function(g){
        makeChip(elSectionRow, g.id, g.name, function(){ groupId=g.id; refreshTrack(true,false); renderChips(); startRun(); });
      });
      var ms=trackModes();
      if(elModeHeading) elModeHeading.style.display = ms.length>1 ? "" : "none";
      elModeRow.style.display = ms.length>1 ? "" : "none";
      ms.forEach(function(m){
        makeChip(elModeRow, m, MODE_LABELS[m]||m, function(){ mode=m; refreshTrack(true,true); renderChips(); startRun(); });
      });
    }

    if(USE_TRACKS){
      TRACKS.forEach(function(t){
        makeChip(elTrackRow, t.id, t.name, function(){ trackId=t.id; refreshTrack(false,false); rebuildTrackChips(); renderChips(); startRun(); });
      });
      refreshTrack(false,false);
      rebuildTrackChips();
    } else {
      if(hasModules){
        cfg.modules.forEach(function(m, mi){
          var rowEl=document.createElement("div"); rowEl.className="group-row";
          var lab=document.createElement("span"); lab.className="group-label"; lab.textContent=m.label;
          var chips=document.createElement("div"); chips.className="chip-row";
          rowEl.appendChild(lab); rowEl.appendChild(chips); elSectionRow.appendChild(rowEl);
          CHOICES.filter(function(c){ return c.mod===mi; }).forEach(function(s){ makeChip(chips, s.id, s.name, function(){ sectionId=s.id; startRun(); }); });
        });
      } else if(CHOICES.length>1){
        CHOICES.forEach(function(s){ makeChip(elSectionRow, s.id, s.name, function(){ sectionId=s.id; startRun(); }); });
      }
      if(modes.length>1){
        modes.forEach(function(m){ makeChip(elModeRow, m, MODE_LABELS[m]||m, function(){ mode=m; startRun(); }); });
      }
    }

    function renderChips(){
      if(USE_TRACKS && elTrackRow) [].forEach.call(elTrackRow.children,function(c){ c.classList.toggle("active",c.dataset.id===String(trackId)); });
      if(elSectionRow) [].forEach.call(elSectionRow.querySelectorAll(".chip"),function(c){ c.classList.toggle("active",c.dataset.id===String(USE_TRACKS?groupId:sectionId)); });
      if(elModeRow) [].forEach.call(elModeRow.children,function(c){ c.classList.toggle("active",c.dataset.id===String(mode)); });
    }

    function choice(){
      if(USE_TRACKS){ return trackGroups().filter(function(g){ return g.id===groupId; })[0] || trackGroups()[0]; }
      return CHOICES.filter(function(s){ return s.id===sectionId; })[0] || CHOICES[0];
    }
    function cards(){ return choice().cards; }
    function sectionLabel(id){
      if(USE_TRACKS){ var g=trackGroups().filter(function(x){ return x.id===id; })[0]; return g?g.name:id; }
      var s=CHOICES.filter(function(x){ return x.id===id; })[0]; return s?(((s.mod!=null)?cfg.modules[s.mod].label.replace(/:\s*$/,'')+': ':(cfg.groupLabel?cfg.groupLabel.replace(/:\s*$/,'')+': ':''))+s.name):id;
    }
    function trackLabel(id){ var t=TRACKS.filter(function(x){ return x.id===id; })[0]; return t?t.name:id; }

    function collapse(){
      elControlsBody.classList.add("hidden"); elControlsSummary.classList.remove("hidden"); elControlsToggle.style.display="";
      var parts=[];
      if(USE_TRACKS){ parts.push(trackLabel(trackId)); parts.push(sectionLabel(groupId)); if(trackModes().length>1) parts.push(MODE_LABELS[mode]||mode); }
      else { if(CHOICES.length>1) parts.push(sectionLabel(sectionId)); if(modes.length>1) parts.push(MODE_LABELS[mode]||mode); }
      elControlsSummary.innerHTML = parts.map(function(p){ return '<span class="accent">'+esc(p)+'</span>'; }).join(" · ") || '<span class="accent">'+esc(MODE_LABELS[mode]||mode)+'</span>';
    }
    function expand(){ elControlsBody.classList.remove("hidden"); elControlsSummary.classList.add("hidden"); }
    elControlsToggle.onclick=function(){ if(elControlsBody.classList.contains("hidden")) expand(); else collapse(); };

    // ---- Storage: best + history ----
    function scopeId(){ return USE_TRACKS ? (trackId+":"+groupId) : sectionId; }
    function bestKey(){ return storageKey+":best:"+scopeId()+":"+mode; }
    function histKey(){ return storageKey+":history"; }
    async function loadBest(){ if(!hasStore())return null; try{ var r=await window.storage.get(bestKey(),false); return r&&r.value?Number(r.value):null; }catch(e){ return null; } }
    async function saveBest(v){ if(!hasStore())return; try{ var c=await loadBest(); if(c===null||v>c) await window.storage.set(bestKey(),String(v),false); }catch(e){} }
    async function loadHistory(){ if(!hasStore())return []; try{ var r=await window.storage.get(histKey(),false); if(!r||!r.value)return []; var p=JSON.parse(r.value); return Array.isArray(p)?p:[]; }catch(e){ return []; } }
    async function appendHistory(entry){ if(!hasStore())return; try{ var l=await loadHistory(); l.push(entry); while(l.length>300)l.shift(); await window.storage.set(histKey(),JSON.stringify(l),false); }catch(e){} }
    async function clearHistory(){ if(!hasStore())return; try{ await window.storage.delete(histKey(),false); }catch(e){} }

    // ---- Lifecycle ----
    // startRun = prepare a fresh round and show the Start screen (controls expanded).
    // beginRound = collapse controls and show the first card (fired by the Start button).
    async function startRun(){
      renderChips();
      expand(); elControlsToggle.style.display="";
      order=shuffle(cards().length); pos=0; reviewed=0; missed=[]; missedForms={}; answered=false;
      elStatProgress.textContent=""; elProgressFill.style.width="0%";
      elStatBest.textContent="";
      var best=await loadBest();
      if(best!==null) elStatBest.textContent = (isScored(mode)?"Best: "+best+" / "+cards().length : "Best: "+best+" of "+cards().length+" known");
      renderStartScreen();
    }
    function renderStartScreen(){
      var total=cards().length;
      var bits=[];
      if(USE_TRACKS){ bits.push(trackLabel(trackId)); bits.push(sectionLabel(groupId)); if(trackModes().length>1) bits.push(MODE_LABELS[mode]||mode); }
      else { if(CHOICES.length>1) bits.push(sectionLabel(sectionId)); if(modes.length>1) bits.push(MODE_LABELS[mode]||mode); }
      var line = bits.length ? bits.join(" · ") + " — " + total + (total===1?" card":" cards") + " ready." : total + (total===1?" card":" cards") + " ready.";
      elStudyArea.innerHTML =
        '<p class="sub" style="margin:0 0 4px;">'+esc(line)+'</p>'+
        '<div class="action-row"><button class="btn btn-primary" id="beginBtn">Start</button></div>';
      document.getElementById("beginBtn").onclick = function(){ collapse(); renderCurrent(); };
    }
    function updateProgress(){
      var total=cards().length;
      elStatProgress.textContent=(mode==="flash"?"Card ":"Question ")+Math.min(pos+1,total)+" of "+total;
      elProgressFill.style.width=(reviewed/total*100)+"%";
    }
    function renderCurrent(){
      if(pos>=order.length) return renderSummary();
      updateProgress(); answered=false; TTS.stop();
      var card=cards()[order[pos]];
      if(mode==="flash") renderFlash(card);
      else if(mode==="listen") renderListen(card);
      else if(mode==="dictate") renderDictate(card);
      else if(mode==="dictatemodel") renderDictate(card, card.model, card.modelEn);
      else if(mode==="oral") renderOral(card);
      else if(mode==="mc") renderMC(card);
      else if(mode==="conj") renderConj(card);
      else if(mode==="conjtable") renderConjTable(card);
      else if(mode==="build") renderBuild(card);
      else renderWrite(card);
    }

    function changedNote(card){
      if(!card.changed || !card.orig) return "";
      return '<div class="changed-note"><p class="cn-tag">Changed from your original</p>'+
             '<p class="cn-orig">You wrote: &ldquo;'+esc(card.orig)+'&rdquo;</p></div>';
    }

    // ---- Flashcards ----
    function renderFlash(card){
      var badge=card.changed?'<span class="changed-badge">corrected</span>':'';
      var note=changedNote(card);
      elStudyArea.innerHTML=
        '<div class="flashcard"><div class="flash-inner" id="flashInner">'+
          '<div class="flash-face flash-front"><p class="flash-tag">Question</p><div class="flash-q">'+esc(card.q)+'</div></div>'+
          '<div class="flash-face flash-back"><p class="flash-tag">Answer'+badge+'</p><div class="flash-a">'+esc(card.a)+'</div></div>'+
        '</div></div>'+
        '<p class="flash-hint">Tap the card to flip</p>'+
        (note?'<div id="flashNote" class="hidden">'+note+'</div>':'')+
        '<div class="action-row">'+
          '<button class="btn btn-ghost" id="againBtn">Study again later</button>'+
          '<button class="btn btn-primary" id="gotBtn">Got it &rsaquo;</button>'+
        '</div>';
      var inner=document.getElementById("flashInner");
      var noteEl=document.getElementById("flashNote");
      function sizeCard(){
        var faces=inner.querySelectorAll(".flash-face:not(.flash-measure)"); var tallest=0;
        for(var i=0;i<faces.length;i++){
          var probe=document.createElement("div"); probe.className="flash-face flash-measure";
          probe.style.position="relative"; probe.style.display="block"; probe.innerHTML=faces[i].innerHTML;
          inner.appendChild(probe); tallest=Math.max(tallest,probe.scrollHeight); inner.removeChild(probe);
        }
        inner.style.height=Math.max(160,tallest)+"px";
      }
      sizeCard(); setTimeout(sizeCard,60);
      if(!mount._resizeHooked){
        window.addEventListener("resize",function(){
          var el=document.getElementById("flashInner"); if(!el)return;
          var faces=el.querySelectorAll(".flash-face:not(.flash-measure)"); var t=0;
          for(var i=0;i<faces.length;i++){ var p=document.createElement("div"); p.className="flash-face flash-measure"; p.style.position="relative"; p.style.display="block"; p.innerHTML=faces[i].innerHTML; el.appendChild(p); t=Math.max(t,p.scrollHeight); el.removeChild(p); }
          el.style.height=Math.max(160,t)+"px";
        });
        mount._resizeHooked=true;
      }
      inner.onclick=function(){ inner.classList.toggle("flipped"); if(noteEl) noteEl.classList.toggle("hidden",!inner.classList.contains("flipped")); };
      document.getElementById("gotBtn").onclick=function(){ reviewed++; pos++; renderCurrent(); };
      document.getElementById("againBtn").onclick=function(){ missed.push(order[pos]); reviewed++; pos++; renderCurrent(); };
    }

    // ---- Multiple choice ----
    function renderMC(card){
      var all=cards(); var pool=[];
      for(var i=0;i<all.length;i++){ if(all[i]!==card && all[i].a!==card.a) pool.push(all[i].a); }
      pool=shuffleArr(pool).slice(0,3);
      var options=shuffleArr([card.a].concat(pool));
      var badge=card.changed?'<span class="changed-badge">corrected</span>':'';
      var html='<p class="prompt-eyebrow">Choose the best answer</p><p class="prompt">'+esc(card.q)+'</p><div class="options" id="opts">';
      options.forEach(function(opt,idx){ html+='<button class="option-btn" data-opt="'+idx+'">'+esc(opt)+'</button>'; });
      html+='</div><div class="feedback" id="fb"></div>'+
        '<div id="mcNote"></div>'+
        '<div class="action-row"><button class="btn btn-primary" id="nextBtn" disabled>Next &rsaquo;</button></div>';
      elStudyArea.innerHTML=html;
      var opts=document.getElementById("opts");
      [].forEach.call(opts.children,function(btn){
        btn.onclick=function(){
          if(answered)return; answered=true;
          var chosen=options[Number(btn.dataset.opt)]; var correct=(chosen===card.a);
          [].forEach.call(opts.children,function(b){ b.disabled=true; if(options[Number(b.dataset.opt)]===card.a) b.classList.add("correct"); });
          if(!correct){ btn.classList.add("incorrect"); missed.push(order[pos]); }
          var fb=document.getElementById("fb"); fb.className="feedback show "+(correct?"good":"bad");
          fb.innerHTML=(correct?"Correct!":"Not quite — the highlighted answer is right.")+(badge&&!correct?" "+badge:"");
          if(card.changed) document.getElementById("mcNote").innerHTML=changedNote(card);
          document.getElementById("nextBtn").disabled=false; reviewed++; updateProgress();
        };
      });
      document.getElementById("nextBtn").onclick=function(){ pos++; renderCurrent(); };
    }

    // ---- Listening (Spanish audio) ----
    function audioControls(card, text){
      var note="", say=(text!=null?text:card.a);
      if(!TTS.ok) note='This device can\u2019t play audio, so the Spanish is shown here: <strong>'+esc(say)+'</strong>';
      return '<div class="audio-row"><button class="btn btn-primary audio-btn" id="playBtn" type="button">\uD83D\uDD0A Play</button>'+
             '<button class="btn btn-ghost audio-btn" id="slowBtn" type="button">\uD83D\uDC22 Slow</button></div>'+
             '<div class="voice-row" id="voiceRow"></div><p class="audio-note" id="audioNote">'+note+'</p>';
    }
    function wireAudio(card, text){
      var say=(text!=null?text:card.a);
      var play=document.getElementById("playBtn"), slow=document.getElementById("slowBtn");
      if(play) play.onclick=function(){ TTS.speak(say,false); };
      if(slow) slow.onclick=function(){ TTS.speak(say,true); };
      function fillVoices(){
        var row=document.getElementById("voiceRow"); if(!row) return;
        var vs=TTS.voices(), note=document.getElementById("audioNote");
        if(!TTS.ok) return;
        if(!vs.length){ row.innerHTML=""; if(note) note.innerHTML="No Spanish voice was found on this device yet, so the audio may not sound Spanish. Try Microsoft Edge or Chrome, or add a Spanish voice in the device\u2019s speech settings."; return; }
        var cur=TTS.current(), h='<label>Voice <select id="voiceSel">';
        vs.forEach(function(v){ h+='<option value="'+esc(v.name)+'"'+(cur&&cur.name===v.name?" selected":"")+'>'+(TTS.natural(v)?"\u2605 ":"")+esc(v.name)+' ('+esc(v.lang)+')</option>'; });
        row.innerHTML=h+'</select></label>';
        var sel=document.getElementById("voiceSel");
        sel.onchange=function(){ TTS.choose(sel.value); TTS.speak(say,false); };
        if(note){
          if(!TTS.natural(cur)) note.innerHTML="Voice sounds robotic? Pick one marked \u2605 in the list if there is one. For the most natural Spanish, open this page in <strong>Microsoft Edge</strong> or <strong>Chrome</strong>; on a Mac or iPad you can also download a Premium Spanish voice under Accessibility \u2192 Spoken Content.";
          else note.textContent="";
        }
      }
      fillVoices(); TTS.onChange(fillVoices);
      // Try to start playing right away; browsers that block it just wait for the Play button.
      setTimeout(function(){ if(!answered) TTS.speak(say,false); }, 300);
    }

    // Listen, then choose the English meaning
    function renderListen(card){
      var all=cards(), seen={}, pool=[]; seen[card.q]=1;
      for(var i=0;i<all.length;i++){ if(!seen[all[i].q]){ seen[all[i].q]=1; pool.push(all[i].q); } }
      var options=shuffleArr([card.q].concat(shuffleArr(pool).slice(0,3)));
      var html='<p class="prompt-eyebrow">Listen, then choose what it means</p>'+audioControls(card)+'<div class="options" id="opts">';
      options.forEach(function(opt,idx){ html+='<button class="option-btn" data-opt="'+idx+'">'+esc(opt)+'</button>'; });
      html+='</div><div class="feedback" id="fb"></div><div id="heardNote"></div>'+
        '<div class="action-row"><button class="btn btn-primary" id="nextBtn" disabled>Next &rsaquo;</button></div>';
      elStudyArea.innerHTML=html; wireAudio(card);
      var opts=document.getElementById("opts");
      [].forEach.call(opts.children,function(btn){
        btn.onclick=function(){
          if(answered)return; answered=true;
          var chosen=options[Number(btn.dataset.opt)]; var correct=(chosen===card.q);
          [].forEach.call(opts.children,function(b){ b.disabled=true; if(options[Number(b.dataset.opt)]===card.q) b.classList.add("correct"); });
          if(!correct){ btn.classList.add("incorrect"); missed.push(order[pos]); }
          var fb=document.getElementById("fb"); fb.className="feedback show "+(correct?"good":"bad");
          fb.innerHTML=correct?"Correct!":"Not quite \u2014 the highlighted answer is right.";
          document.getElementById("heardNote").innerHTML='<div class="model-answer"><p class="ma-tag">You heard</p><p>'+esc(card.a)+'</p></div>';
          document.getElementById("nextBtn").disabled=false; reviewed++; updateProgress();
        };
      });
      document.getElementById("nextBtn").onclick=function(){ pos++; renderCurrent(); };
    }

    // Compare what was typed with what was said, word by word (ignores case and punctuation).
    function wordDiff(typed, target){
      var gw=normSpoken(target).split(" ").filter(Boolean), tw=normSpoken(typed).split(" ").filter(Boolean);
      var n=gw.length, m=tw.length, dp=[], i, j;
      for(i=0;i<=n;i++){ dp.push([]); for(j=0;j<=m;j++) dp[i].push(0); }
      for(i=n-1;i>=0;i--) for(j=m-1;j>=0;j--){
        dp[i][j] = (stripAccents(gw[i])===stripAccents(tw[j])) ? dp[i+1][j+1]+1 : Math.max(dp[i+1][j], dp[i][j+1]);
      }
      var res=gw.map(function(w){ return { w:w, st:"miss" }; }); i=0; j=0;
      while(i<n && j<m){
        if(stripAccents(gw[i])===stripAccents(tw[j])){ res[i].st = (gw[i]===tw[j]) ? "ok" : "accent"; i++; j++; }
        else if(dp[i+1][j]>=dp[i][j+1]) i++; else j++;
      }
      return res;
    }
    function diffHtml(typed, target){
      var d=wordDiff(typed, target), got=d.filter(function(x){ return x.st!=="miss"; }).length;
      var html='<p class="diff-line">'+d.map(function(x){ return '<span class="w-'+x.st+'">'+esc(x.w)+'</span>'; }).join(" ")+'</p>'+
        '<p class="diff-legend"><span class="w-ok">green</span> heard right \u00b7 <span class="w-accent">orange</span> right word, check the accent \u00b7 <span class="w-miss">red</span> missed or different</p>';
      return { html:html, got:got, total:d.length };
    }

    // Listen, then type the Spanish you hear (dictation).
    // forceText/forceMeaning let a card dictate something other than its main phrase (e.g. the sample answer).
    function renderDictate(card, forceText, forceMeaning){
      var target = forceText!=null ? forceText : (card.say!=null ? card.say : card.a);
      var meaning = forceMeaning!=null ? forceMeaning : (card.say!=null ? card.en : card.q);
      var multi = target.length>70;
      elStudyArea.innerHTML=
        '<p class="prompt-eyebrow">Listen, then type what you hear in Spanish</p>'+audioControls(card, target)+
        '<textarea class="write-area" id="dictBox" rows="'+(multi?4:2)+'" placeholder="Type what you hear..." autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>'+
        accentRow("dictBox")+
        '<div class="action-row"><button class="btn btn-primary" id="checkBtn" type="button">Check answer</button></div>'+
        '<div id="revealArea"></div>';
      var box=document.getElementById("dictBox"); wireAccents(elStudyArea, box); wireAudio(card, target);
      document.getElementById("checkBtn").onclick=function(){
        if(answered)return; answered=true; box.disabled=true; document.getElementById("checkBtn").disabled=true;
        var blank=!box.value.trim();
        var exact=!blank && normSpoken(box.value)===normSpoken(target);
        var accentOnly=!blank && !exact && stripAccents(normSpoken(box.value))===stripAccents(normSpoken(target));
        var autoCorrect=exact||accentOnly;
        var df=diffHtml(box.value, target);
        var subLine = blank ? "Nothing was typed." : exact ? "You heard it exactly." : accentOnly ? "Right words \u2014 just check the accent marks." : "You got "+df.got+" of "+df.total+" words.";
        function renderVerdict(isCorrect){
          var banner='<div class="verdict '+(isCorrect?"correct":"wrong")+'"><p class="v-line">'+(isCorrect?"Marked correct":"Marked as missed")+'</p><p class="v-sub">'+subLine+' You can change this below.</p></div>';
          var actions='<div class="verdict-actions"><p class="lead">'+(isCorrect?"Not right after all?":"Actually got it?")+'</p><div class="action-row">'+
            (isCorrect?'<button class="btn btn-ghost" id="flipBtn">Change to missed</button>':'<button class="btn btn-ghost" id="flipBtn">Change to correct</button>')+
            '<button class="btn btn-primary" id="acceptBtn">Accept &amp; continue &rsaquo;</button></div></div>';
          document.getElementById("verdictWrap").innerHTML=banner+actions;
          document.getElementById("flipBtn").onclick=function(){ renderVerdict(!isCorrect); };
          document.getElementById("acceptBtn").onclick=function(){ if(!isCorrect) missed.push(order[pos]); reviewed++; pos++; renderCurrent(); };
        }
        document.getElementById("revealArea").innerHTML=
          '<div class="model-answer"><p class="ma-tag">What was said</p>'+(blank?'<p>'+esc(target)+'</p>':df.html)+
          (blank?'':'<p class="sub" style="margin:8px 0 0;">You typed: '+esc(box.value.trim())+'</p>')+
          '<p class="sub" style="margin:8px 0 0;">'+esc(meaning)+'</p></div><div id="verdictWrap"></div>';
        renderVerdict(autoCorrect);
      };
    }

    // Oral exam practice: hear the Spanish question, answer out loud, then check the help + sample answer.
    // Card fields: q (Spanish question, spoken), n (label), en (English), tips[], vocab[], model (Spanish sample), modelEn
    var oralHideText = false;
    function listHtml(items){ return '<ul class="oral-list">'+(items||[]).map(function(t){ return '<li>'+esc(t)+'</li>'; }).join("")+'</ul>'; }
    function renderOral(card){
      var html='<p class="prompt-eyebrow">'+esc(card.n||"Question")+' \u00b7 say your answer out loud</p>'+
        '<p class="prompt oral-q" id="oralQ">'+esc(card.q)+'</p>'+
        audioControls(card, card.q)+
        '<label class="oral-toggle"><input type="checkbox" id="hideQ"'+(oralHideText?" checked":"")+'> Hide the written question (listening practice)</label>'+
        '<div class="action-row"><button class="btn btn-primary" id="helpBtn" type="button">Show help &amp; sample answer</button></div>'+
        '<div id="oralHelp" class="hidden"></div>';
      elStudyArea.innerHTML=html; wireAudio(card, card.q);
      var q=document.getElementById("oralQ"), hide=document.getElementById("hideQ");
      function applyHide(){ q.style.visibility = (hide.checked && TTS.ok) ? "hidden" : "visible"; q.style.minHeight = "1.4em"; }
      hide.onchange=function(){ oralHideText=hide.checked; applyHide(); }; applyHide();
      document.getElementById("helpBtn").onclick=function(){
        if(answered) return; answered=true; TTS.stop(); q.style.visibility="visible";
        var h=document.getElementById("helpBtn"); h.disabled=true;
        var help=document.getElementById("oralHelp"); help.classList.remove("hidden");
        help.innerHTML=
          '<div class="model-answer"><p class="ma-tag">In English</p><p>'+esc(card.en||"")+'</p></div>'+
          (card.tips&&card.tips.length?'<div class="oral-block"><p class="ma-tag">Your answer should include</p>'+listHtml(card.tips)+'</div>':'')+
          (card.vocab&&card.vocab.length?'<div class="oral-block"><p class="ma-tag">Useful words</p>'+listHtml(card.vocab)+'</div>':'')+
          (card.model?'<div class="oral-block"><p class="ma-tag">Sample answer (yours will be different)</p><p class="oral-model">'+esc(card.model)+'</p>'+
            (card.modelEn?'<p class="sub" style="margin:0 0 8px;">'+esc(card.modelEn)+'</p>':'')+
            '<div class="audio-row"><button class="btn btn-ghost audio-btn" id="playModelBtn" type="button">\uD83D\uDD0A Hear sample</button><button class="btn btn-ghost audio-btn" id="slowModelBtn" type="button">\uD83D\uDC22 Slow</button></div></div>':'')+
          '<p class="lead" style="margin:12px 0 6px;">How did your answer go?</p>'+
          '<div class="action-row"><button class="btn btn-ghost" id="againBtn" type="button">Study again later</button><button class="btn btn-primary" id="gotBtn" type="button">Got it &rsaquo;</button></div>';
        var pm=document.getElementById("playModelBtn"), sm=document.getElementById("slowModelBtn");
        if(pm) pm.onclick=function(){ TTS.speak(card.model,false); };
        if(sm) sm.onclick=function(){ TTS.speak(card.model,true); };
        document.getElementById("gotBtn").onclick=function(){ TTS.stop(); reviewed++; pos++; renderCurrent(); };
        document.getElementById("againBtn").onclick=function(){ TTS.stop(); missed.push(order[pos]); reviewed++; pos++; renderCurrent(); };
        updateProgress();
      };
    }

    // ---- Write-in (auto-grade + accept/override) ----
    // Strict tools (strictMatch) require an exact match incl. accents; loose
    // tools use the forgiving prose keyword heuristic.
    function strictEqual(a,b){ return String(a).trim().toLowerCase() === String(b).trim().toLowerCase(); }
    var ACCENT_KEYS = ["á","é","í","ó","ú","ñ","ü"];
    function accentRow(targetId){
      return '<div class="accent-row" data-target="'+targetId+'">'+
        ACCENT_KEYS.map(function(c){ return '<button type="button" class="accent-key" data-char="'+c+'">'+c+'</button>'; }).join("")+
        '</div>';
    }
    function wireAccents(scope, box){
      var row = scope.querySelector(".accent-row"); if(!row) return;
      row.querySelectorAll(".accent-key").forEach(function(btn){
        btn.addEventListener("mousedown", function(e){ e.preventDefault(); });
        btn.onclick=function(){
          if(box.disabled) return;
          var s=box.selectionStart==null?box.value.length:box.selectionStart;
          var e=box.selectionEnd==null?box.value.length:box.selectionEnd;
          box.value=box.value.slice(0,s)+btn.dataset.char+box.value.slice(e);
          box.focus(); try{ box.setSelectionRange(s+1,s+1); }catch(_){}
        };
      });
    }

    function renderWrite(card){
      var accents = strictMatch ? accentRow("writeBox") : "";
      elStudyArea.innerHTML=
        '<p class="prompt-eyebrow">Write your answer, then check it</p><p class="prompt">'+esc(card.q)+'</p>'+
        '<textarea class="write-area" id="writeBox" rows="'+(strictMatch?1:3)+'" placeholder="Type your answer..."></textarea>'+
        accents+
        '<div class="action-row"><button class="btn btn-primary" id="checkBtn">Check answer</button></div>'+
        '<div id="revealArea"></div>';
      var box=document.getElementById("writeBox"); box.focus();
      if(strictMatch) wireAccents(elStudyArea, box);
      document.getElementById("checkBtn").onclick=function(){
        if(answered)return; answered=true; box.disabled=true; document.getElementById("checkBtn").disabled=true;
        var blank=!box.value.trim();
        var badge=card.changed?'<span class="changed-badge">corrected</span>':'';
        var autoCorrect, subLine;
        if(strictMatch){
          autoCorrect = !blank && strictEqual(box.value, card.a);
          subLine = blank ? "Nothing was typed." : (autoCorrect ? "Exact match." : "That doesn\u2019t match — check spelling and accents.");
        } else {
          var typed=norm(box.value);
          var aw=norm(card.a).split(" ").filter(function(w){ return w.length>4; });
          var uw=aw.filter(function(w,i){ return aw.indexOf(w)===i; });
          var hit=uw.filter(function(w){ return typed.indexOf(w)!==-1; }).length;
          var pct=uw.length?Math.round(hit/uw.length*100):0;
          autoCorrect=!blank && pct>=55;
          subLine = blank ? "Nothing was typed." : ("Your answer matched about "+pct+"% of the key terms.");
        }
        function renderVerdict(isCorrect){
          var banner='<div class="verdict '+(isCorrect?"correct":"wrong")+'">'+
            '<p class="v-line">'+(isCorrect?"Marked correct":"Marked as missed")+'</p>'+
            '<p class="v-sub">'+subLine+' You can change this below.</p></div>';
          var actions='<div class="verdict-actions"><p class="lead">'+(isCorrect?"Not right after all?":"Actually got it?")+'</p>'+
            '<div class="action-row">'+
              (isCorrect?'<button class="btn btn-ghost" id="flipBtn">Change to missed</button>':'<button class="btn btn-ghost" id="flipBtn">Change to correct</button>')+
              '<button class="btn btn-primary" id="acceptBtn">Accept &amp; continue &rsaquo;</button>'+
            '</div></div>';
          document.getElementById("verdictWrap").innerHTML=banner+actions;
          document.getElementById("flipBtn").onclick=function(){ renderVerdict(!isCorrect); };
          document.getElementById("acceptBtn").onclick=function(){ if(!isCorrect) missed.push(order[pos]); reviewed++; pos++; renderCurrent(); };
        }
        document.getElementById("revealArea").innerHTML=
          '<div class="model-answer"><p class="ma-tag">Answer'+badge+'</p><p>'+esc(card.a)+'</p></div>'+
          changedNote(card)+'<div id="verdictWrap"></div>';
        renderVerdict(autoCorrect);
      };
    }

    // ---- Conjugation (Spanish): show English + a random pronoun, type the form ----
    function renderConj(card){
      var forms = card.forms || [];
      if(!forms.length){ // safety: card without forms
        elStudyArea.innerHTML='<p class="sub">This card has no conjugation data.</p>'+
          '<div class="action-row"><button class="btn btn-primary" id="skipBtn">Next &rsaquo;</button></div>';
        document.getElementById("skipBtn").onclick=function(){ reviewed++; pos++; renderCurrent(); };
        return;
      }
      var pi = Math.floor(Math.random()*Math.min(PRONOUNS.length, forms.length));
      var pronoun = PRONOUNS[pi];
      var answer = forms[pi];
      var badge=card.changed?'<span class="changed-badge">corrected</span>':'';
      var stemNote = card.stemType ? ' <span style="color:var(--ink-dim);font-weight:400;">('+esc(card.stemType)+')</span>' : '';
      elStudyArea.innerHTML=
        '<p class="prompt-eyebrow">Conjugate — present tense</p>'+
        '<p class="prompt">'+esc(card.q)+stemNote+'<br><span style="color:var(--accent);font-weight:600;">'+esc(pronoun)+'</span></p>'+
        '<textarea class="write-area" id="writeBox" rows="1" placeholder="Type the conjugated verb..."></textarea>'+
        accentRow("writeBox")+
        '<div class="action-row"><button class="btn btn-primary" id="checkBtn">Check answer</button></div>'+
        '<div id="revealArea"></div>';
      var box=document.getElementById("writeBox"); box.focus();
      wireAccents(elStudyArea, box);
      document.getElementById("checkBtn").onclick=function(){
        if(answered)return; answered=true; box.disabled=true; document.getElementById("checkBtn").disabled=true;
        var blank=!box.value.trim();
        var isRight=!blank && strictEqual(box.value, answer);
        var sub = blank?"Nothing was typed.":(isRight?"Exact match.":"That doesn\u2019t match — check spelling and accents.");
        function renderVerdict(isCorrect){
          var banner='<div class="verdict '+(isCorrect?"correct":"wrong")+'">'+
            '<p class="v-line">'+(isCorrect?"Marked correct":"Marked as missed")+'</p>'+
            '<p class="v-sub">'+sub+' You can change this below.</p></div>';
          var actions='<div class="verdict-actions"><p class="lead">'+(isCorrect?"Not right after all?":"Actually got it?")+'</p>'+
            '<div class="action-row">'+
              (isCorrect?'<button class="btn btn-ghost" id="flipBtn">Change to missed</button>':'<button class="btn btn-ghost" id="flipBtn">Change to correct</button>')+
              '<button class="btn btn-primary" id="acceptBtn">Accept &amp; continue &rsaquo;</button>'+
            '</div></div>';
          document.getElementById("verdictWrap").innerHTML=banner+actions;
          document.getElementById("flipBtn").onclick=function(){ renderVerdict(!isCorrect); };
          document.getElementById("acceptBtn").onclick=function(){ if(!isCorrect) missed.push(order[pos]); reviewed++; pos++; renderCurrent(); };
        }
        document.getElementById("revealArea").innerHTML=
          '<div class="model-answer"><p class="ma-tag">Answer'+badge+'</p><p>'+esc(pronoun)+' '+esc(answer)+'</p></div>'+
          changedNote(card)+'<div id="verdictWrap"></div>';
        renderVerdict(isRight);
      };
    }

    // ---- Conjugation TABLE: fill in all pronouns; grade each ----
    function renderConjTable(card){
      var forms = card.forms || [];
      if(!forms.length){
        elStudyArea.innerHTML='<p class="sub">This card has no conjugation data.</p>'+
          '<div class="action-row"><button class="btn btn-primary" id="skipBtn">Next &rsaquo;</button></div>';
        document.getElementById("skipBtn").onclick=function(){ reviewed++; pos++; renderCurrent(); };
        return;
      }
      var n = Math.min(PRONOUNS.length, forms.length);
      var badge=card.changed?'<span class="changed-badge">corrected</span>':'';
      var stemNote = card.stemType ? ' <span style="color:var(--ink-dim);font-weight:400;">('+esc(card.stemType)+')</span>' : '';
      var rows='';
      for(var i=0;i<n;i++){
        rows+='<div class="conj-row">'+
          '<label class="conj-pron">'+esc(PRONOUNS[i])+'</label>'+
          '<input class="conj-input" id="ct'+i+'" type="text" autocomplete="off" autocapitalize="off" spellcheck="false">'+
        '</div>';
      }
      elStudyArea.innerHTML=
        '<p class="prompt-eyebrow">Conjugate all forms — present tense</p>'+
        '<p class="prompt">'+esc(card.q)+stemNote+'</p>'+
        '<div class="conj-table" id="conjTable">'+rows+'</div>'+
        accentRow("ct0")+
        '<div class="action-row"><button class="btn btn-primary" id="checkBtn">Check answers</button></div>'+
        '<div id="revealArea"></div>';
      // Accent keys target the last-focused conj input.
      var lastBox=document.getElementById("ct0");
      for(var j=0;j<n;j++){ (function(el){ el.addEventListener("focus",function(){ lastBox=el; }); })(document.getElementById("ct"+j)); }
      var arow=elStudyArea.querySelector(".accent-row");
      if(arow){ arow.querySelectorAll(".accent-key").forEach(function(btn){
        btn.addEventListener("mousedown",function(e){ e.preventDefault(); });
        btn.onclick=function(){ var b=lastBox; if(!b||b.disabled)return; var s=b.selectionStart==null?b.value.length:b.selectionStart,e=b.selectionEnd==null?b.value.length:b.selectionEnd; b.value=b.value.slice(0,s)+btn.dataset.char+b.value.slice(e); b.focus(); try{ b.setSelectionRange(s+1,s+1); }catch(_){}}; }); }
      document.getElementById("ct0").focus();

      document.getElementById("checkBtn").onclick=function(){
        if(answered)return; answered=true;
        var wrongForms=[]; var anyWrong=false;
        for(var i=0;i<n;i++){
          var el=document.getElementById("ct"+i); el.disabled=true;
          var ok = strictEqual(el.value, forms[i]);
          el.classList.add(ok?"conj-ok":"conj-bad");
          if(!ok){ anyWrong=true; wrongForms.push(PRONOUNS[i]); }
        }
        document.getElementById("checkBtn").disabled=true;
        var correctByDefault=!anyWrong;
        // Build the answer key + which were wrong.
        var keyRows='';
        for(var k=0;k<n;k++){ keyRows+='<div class="conj-key-row"><span class="conj-pron">'+esc(PRONOUNS[k])+'</span><span>'+esc(forms[k])+'</span></div>'; }
        function renderVerdict(isCorrect){
          var sub = isCorrect ? "All forms correct." : (wrongForms.length+" of "+n+" forms were off: "+wrongForms.join(", ")+".");
          var banner='<div class="verdict '+(isCorrect?"correct":"wrong")+'">'+
            '<p class="v-line">'+(isCorrect?"Marked correct":"Marked as missed")+'</p>'+
            '<p class="v-sub">'+esc(sub)+' You can change this below.</p></div>';
          var actions='<div class="verdict-actions"><p class="lead">'+(isCorrect?"Not right after all?":"Actually got it?")+'</p>'+
            '<div class="action-row">'+
              (isCorrect?'<button class="btn btn-ghost" id="flipBtn">Change to missed</button>':'<button class="btn btn-ghost" id="flipBtn">Change to correct</button>')+
              '<button class="btn btn-primary" id="acceptBtn">Accept &amp; continue &rsaquo;</button>'+
            '</div></div>';
          document.getElementById("verdictWrap").innerHTML=banner+actions;
          document.getElementById("flipBtn").onclick=function(){ renderVerdict(!isCorrect); };
          document.getElementById("acceptBtn").onclick=function(){
            if(!isCorrect){ missed.push(order[pos]); missedForms[order[pos]]=(missedForms[order[pos]]||[]).concat(wrongForms); }
            reviewed++; pos++; renderCurrent();
          };
        }
        document.getElementById("revealArea").innerHTML=
          '<div class="model-answer"><p class="ma-tag">Answer key'+badge+'</p><div class="conj-key">'+keyRows+'</div></div>'+
          changedNote(card)+'<div id="verdictWrap"></div>';
        renderVerdict(correctByDefault);
      };
    }

    function renderBuild(card){
      var answer = card.a || "";
      var chars = answer.split("");                       // includes spaces
      var letterIdx = [];                                 // indices in `chars` that are letters (not spaces)
      chars.forEach(function(ch,i){ if(ch !== " ") letterIdx.push(i); });
      var needed = letterIdx.length;

      // Tiles: one per letter, shuffled. Each tile knows its character.
      var tiles = letterIdx.map(function(i,k){ return { id:k, ch:chars[i] }; });
      var bankOrder = shuffle(tiles.length); // display order of tiles in the bank
      var placed = [];                        // tile ids placed, in order
      var badge = card.changed ? '<span class="changed-badge">corrected</span>' : '';

      elStudyArea.innerHTML =
        '<p class="prompt-eyebrow">Build the Spanish — tap the letters in order</p>'+
        '<p class="prompt">'+esc(card.q)+'</p>'+
        '<div class="build-zone" id="buildZone"></div>'+
        '<div class="bank" id="bank"></div>'+
        '<div class="action-row">'+
          '<button class="btn btn-ghost" id="undoBtn">Undo</button>'+
          '<button class="btn btn-ghost" id="clearBtn">Clear</button>'+
          '<button class="btn btn-ghost" id="revealBtn">Show answer</button>'+
        '</div>'+
        '<p class="build-hint" id="buildHint"></p>'+
        '<div id="revealArea"></div>';

      var zone = document.getElementById("buildZone");
      var bank = document.getElementById("bank");

      function currentString(){
        // Reconstruct with spaces auto-filled at the right positions.
        var out = "", li = 0;
        for(var i=0;i<chars.length;i++){
          if(chars[i]===" "){ out += " "; }
          else { out += (li < placed.length ? tiles[placed[li]].ch : ""); li++; }
        }
        return out;
      }

      function drawBank(){
        bank.innerHTML = bankOrder.map(function(tid){
          var used = placed.indexOf(tid) !== -1;
          return '<button class="bank-tile'+(used?' used':'')+'" data-tid="'+tid+'">'+esc(tiles[tid].ch)+'</button>';
        }).join("");
        bank.querySelectorAll(".bank-tile").forEach(function(btn){
          btn.onclick = function(){
            if(answered) return;
            var tid = Number(btn.dataset.tid);
            if(placed.indexOf(tid) !== -1) return;
            placed.push(tid);
            drawZone(); drawBank();
            if(placed.length === needed) autoCheck();
          };
        });
      }

      function drawZone(){
        if(placed.length === 0){
          zone.className = "build-zone";
          zone.innerHTML = '<span class="build-placeholder">Tap letters below…</span>';
          return;
        }
        // Render placed letters with spaces shown as gaps.
        var html = "", li = 0;
        for(var i=0;i<chars.length;i++){
          if(chars[i]===" "){ if(li>0 && li<=placed.length){ html += '<span class="build-slot space"></span>'; } }
          else {
            if(li < placed.length){ html += '<span class="build-slot" data-pos="'+li+'">'+esc(tiles[placed[li]].ch)+'</span>'; }
            li++;
          }
        }
        zone.innerHTML = html;
        zone.querySelectorAll(".build-slot[data-pos]").forEach(function(sl){
          sl.onclick = function(){
            if(answered) return;
            var pos = Number(sl.dataset.pos);
            placed.splice(pos, 1);   // remove that letter, shift the rest back
            zone.className = "build-zone";
            drawZone(); drawBank();
          };
        });
      }

      function finish(isCorrectDefault){
        answered = true;
        var badge2 = card.changed ? '<span class="changed-badge">corrected</span>' : '';
        function renderVerdict(isCorrect){
          zone.className = "build-zone " + (isCorrect ? "correct" : "wrong");
          var banner='<div class="verdict '+(isCorrect?"correct":"wrong")+'">'+
            '<p class="v-line">'+(isCorrect?"Correct!":"Not quite")+'</p>'+
            '<p class="v-sub">You can change this below.</p></div>';
          var actions='<div class="verdict-actions"><p class="lead">'+(isCorrect?"Not right after all?":"Actually got it?")+'</p>'+
            '<div class="action-row">'+
              (isCorrect?'<button class="btn btn-ghost" id="flipBtn">Change to missed</button>':'<button class="btn btn-ghost" id="flipBtn">Change to correct</button>')+
              '<button class="btn btn-primary" id="acceptBtn">Accept &amp; continue &rsaquo;</button>'+
            '</div></div>';
          document.getElementById("revealArea").innerHTML =
            '<div class="model-answer"><p class="ma-tag">Answer'+badge2+'</p><p>'+esc(answer)+'</p></div>'+
            changedNote(card)+'<div id="verdictWrap2">'+banner+actions+'</div>';
          document.getElementById("flipBtn").onclick=function(){ renderVerdict(!isCorrect); };
          document.getElementById("acceptBtn").onclick=function(){ if(!isCorrect) missed.push(order[pos]); reviewed++; pos++; renderCurrent(); };
        }
        renderVerdict(isCorrectDefault);
      }

      function autoCheck(){
        var ok = currentString().trim().toLowerCase() === answer.trim().toLowerCase();
        finish(ok);
      }

      document.getElementById("undoBtn").onclick = function(){ if(answered||!placed.length) return; placed.pop(); zone.className="build-zone"; drawZone(); drawBank(); };
      document.getElementById("clearBtn").onclick = function(){ if(answered) return; placed=[]; zone.className="build-zone"; drawZone(); drawBank(); };
      document.getElementById("revealBtn").onclick = function(){ if(answered) return; finish(false); };

      drawZone(); drawBank();
    }

    async function renderSummary(){
      elProgressFill.style.width="100%"; elStatProgress.textContent="Done";
      var total=cards().length; var score=total-uniq(missed).length;
      await saveBest(score);
      await appendHistory({ t:Date.now(), section:scopeId(), sectionLabel:(USE_TRACKS?(trackLabel(trackId)+" · "+sectionLabel(groupId)):sectionLabel(sectionId)), mode:mode, total:total, score:score, missed:uniq(missed).map(function(i){ return cards()[i].q; }) });
      var best=await loadBest();
      elStatBest.textContent=(isScored(mode)?"Best: "+best+" / "+total:"Best: "+best+" of "+total+" known");

      var reviewHtml, um=uniq(missed);
      if(um.length){
        var rows=um.map(function(i){
          var c=cards()[i];
          var b=c.changed?'<span class="rc">corrected</span>':'';
          var wf = (mode==="conjtable" && missedForms[i] && missedForms[i].length)
            ? '<span class="ra">missed: '+esc(uniqStr(missedForms[i]).join(", "))+'</span>'
            : '<span class="ra">'+esc(c.a)+'</span>';
          return '<li><span class="rq">'+esc(c.q)+'</span>'+b+wf+'</li>';
        }).join("");
        reviewHtml='<div class="review-block"><p class="review-title">Review these ('+um.length+'):</p><ul class="review-list">'+rows+'</ul></div>';
      } else {
        reviewHtml='<p class="review-perfect">Perfect — you knew them all! 🎉</p>';
      }
      elStudyArea.innerHTML=
        '<div class="summary"><p class="big">'+(isScored(mode)?(score+" / "+total):"Nice work!")+'</p>'+
        '<p>'+(isScored(mode)?"correct":(score+" of "+total+" known"))+'</p>'+reviewHtml+
        '<div class="action-row" style="justify-content:center"><button class="btn btn-primary" id="restartBtn">Go again</button></div></div>';
      document.getElementById("restartBtn").onclick=startRun;
    }
    function uniq(arr){ var s={},o=[]; arr.forEach(function(i){ if(!s[i]){ s[i]=1; o.push(i); } }); return o; }
    function uniqStr(arr){ var s={},o=[]; (arr||[]).forEach(function(x){ if(!s[x]){ s[x]=1; o.push(x); } }); return o; }

    // ---- Results / patterns screen ----
    async function openResults(){
      elControlsBody.classList.add("hidden"); elControlsSummary.classList.add("hidden");
      elControlsToggle.style.display="none"; elViewResults.style.display="none";
      elStudyCard.classList.add("hidden"); elResults.classList.remove("hidden");
      elResultsBody.innerHTML='<p class="results-empty">Loading…</p>';
      var history=await loadHistory();
      if(!history.length){ elResultsBody.innerHTML='<p class="results-empty">No completed rounds yet. Finish a round and your results — including which questions you missed — will show up here.</p>'; return; }

      var groups={};
      history.forEach(function(h){ var k=h.section+"|@|"+h.mode; (groups[k]=groups[k]||[]).push(h); });
      var html='<p class="results-intro">Every completed round is saved here. The badge shows how many times you\u2019ve missed each question across all your runs — the higher, the more worth drilling.</p>';
      Object.keys(groups).forEach(function(key){
        var runs=groups[key].slice().sort(function(a,b){ return b.t-a.t; });
        var modeId=key.split("|@|")[1];
        var label=(runs[0] && runs[0].sectionLabel) ? runs[0].sectionLabel : key.split("|@|")[0];
        html+='<p class="rp-title">'+esc(label)+' · '+esc(MODE_LABELS[modeId]||modeId)+' — '+runs.length+(runs.length===1?" run":" runs")+'</p>';
        var freq={}; runs.forEach(function(r){ (r.missed||[]).forEach(function(q){ freq[q]=(freq[q]||0)+1; }); });
        var items=Object.keys(freq).sort(function(a,b){ return freq[b]-freq[a]; });
        if(!items.length){ html+='<p class="run-perfect">No misses recorded here. 🎉</p>'; }
        else { html+='<div>'; items.forEach(function(q){ var n=freq[q]; html+='<div class="miss-item"><div class="miss-q">'+esc(q)+'</div><span class="miss-count '+(n===1?"count-1":"")+'">'+n+'×</span></div>'; }); html+='</div>'; }
        html+='<div>'; runs.forEach(function(r){
          var mt=(r.missed&&r.missed.length)?'<span class="m">Missed:</span> '+r.missed.map(esc).join(", "):'<span class="run-perfect">Perfect run.</span>';
          html+='<div class="run-row"><span class="run-when">'+fmtDate(r.t)+'</span>'+
            '<span class="run-meta">'+(isScored(r.mode)?(r.score+" / "+r.total+" correct"):(r.score+" of "+r.total+" known"))+'</span>'+
            '<div class="run-missed">'+mt+'</div></div>';
        }); html+='</div>';
      });
      html+='<div class="action-row" style="margin-top:18px;"><button class="link-btn" id="clearHistBtn">Clear results history</button></div>';
      elResultsBody.innerHTML=html;
      document.getElementById("clearHistBtn").onclick=async function(){ await clearHistory(); openResults(); };
    }
    function closeResults(){ elResults.classList.add("hidden"); elViewResults.style.display=""; elStudyCard.classList.remove("hidden"); }
    function fmtDate(ts){ try{ var d=new Date(ts); var mo=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return mo[d.getMonth()]+" "+d.getDate()+", "+d.toLocaleTimeString(undefined,{hour:"numeric",minute:"2-digit"}); }catch(e){ return ""; } }

    elViewResults.onclick=openResults; elCloseResults.onclick=closeResults;

    // ---- Init ----
    renderChips(); startRun();
  }

  return { mount: mount, version: 5 };
})();
