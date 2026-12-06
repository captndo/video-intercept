const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const source=fs.readFileSync(`${__dirname}/../src/background.js`,'utf8');
function setup(){
 const listeners={}, data={};
 const event=name=>({addListener:fn=>listeners[name]=fn});
 const context=vm.createContext({URL,console,chrome:{webRequest:{onHeadersReceived:event('headers')},webNavigation:{onCommitted:event('nav')},tabs:{onRemoved:event('remove')},storage:{session:{get:async k=>({[k]:data[k]}),set:async x=>Object.assign(data,x),remove:async k=>delete data[k]}},runtime:{id:'test',getURL:path=>'chrome-extension://test/'+path,onMessage:event('message')}}});
 context.importScripts = path => vm.runInContext(fs.readFileSync(`${__dirname}/../src/${path}`,'utf8'), context);
 vm.runInContext(source,context);
 const send=(type,tabId=1)=>new Promise(resolve=>listeners.message({target:'background',type,tabId},{id:'test',url:'chrome-extension://test/popup.html'},resolve));
 const observe=(name,tabId=1,folder='asset',statusCode=200)=>listeners.headers({tabId,statusCode,url:`https://example.test/${folder}/${name}.m3u8`});
 return {context,send,observe,listeners};
}
test('CMAF pair is detected, newest rendition chosen, and URLs remain internal',async()=>{
 const p=setup(); p.observe('lesson_AAC_128_t0'); assert.equal((await p.send('CANDIDATE')).ready,false);
 p.observe('lesson_540'); assert.equal((await p.send('CANDIDATE')).mode,'cmaf');
 p.observe('lesson_1080'); const result=await p.send('CANDIDATE'); assert.equal(result.ready,true); assert.equal(result.url,undefined);
 const selected=await vm.runInContext('loadCandidates(1).then(selectCandidate)',p.context);
 assert.match(selected.url,/_1080\.m3u8$/); assert.match(selected.audioUrl,/_AAC_128_t0\.m3u8$/);
});
test('unrelated assets and tabs do not pair; navigation clears old candidates',async()=>{
 const p=setup(); p.observe('lesson_540'); p.observe('lesson_AAC_128_t0',2); assert.equal((await p.send('CANDIDATE')).ready,false);
 p.observe('lesson_AAC_128_t0',1,'different'); assert.equal((await p.send('CANDIDATE')).ready,false);
 p.observe('lesson_AAC_128_t0'); assert.equal((await p.send('CANDIDATE')).ready,true);
 p.listeners.nav({tabId:1,frameId:0}); assert.equal((await p.send('CANDIDATE')).ready,false);
});
test('legacy HLS is detected, unsuccessful requests ignored',async()=>{
 const p=setup(); p.observe('playlist',1,'asset',403); assert.equal((await p.send('CANDIDATE')).ready,false);
 p.observe('playlist'); assert.equal((await p.send('CANDIDATE')).mode,'ts');
});
