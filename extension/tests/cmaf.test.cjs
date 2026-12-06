const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const context=vm.createContext({URL,recordingSignal:()=>AbortSignal.timeout(15_000), fetch:async()=>{}});
const recorder=fs.readFileSync(`${__dirname}/../src/recorder.js`,'utf8');
vm.runInContext(recorder.slice(recorder.indexOf('function parseAttributes'),recorder.indexOf('function parsePlaylist')),context);
vm.runInContext(fs.readFileSync(`${__dirname}/../src/cmaf.js`,'utf8'),context);
const fixture=`#EXTM3U
#EXT-X-MAP:URI="track.mp4",BYTERANGE="20@0"
#EXTINF:4,
#EXT-X-BYTERANGE:10@20
track.mp4
#EXTINF:4,
#EXT-X-BYTERANGE:12
track.mp4
#EXT-X-ENDLIST`;
const parse=s=>context.parseCmaf(s,'http://localhost/media/index.m3u8');
test('explicit and implicit ranges, initialization and relative URI',()=>{
 const p=parse(fixture); assert.equal(p.init.end,19); assert.equal(p.segments[0].start,20); assert.equal(p.segments[1].start,30); assert.equal(p.segments[1].end,41); assert.equal(p.segments[1].url,'http://localhost/media/track.mp4');
});
test('rejects encrypted, live and invalid implicit range playlists',()=>{
 assert.throws(()=>parse(fixture.replace('#EXTINF:4,','#EXT-X-KEY:METHOD=SAMPLE-AES\n#EXTINF:4,')),/Encrypted/);
 assert.throws(()=>parse(fixture.replace('#EXT-X-ENDLIST','')),/complete/);
 assert.throws(()=>parse(fixture.replace('10@20','10')),/offset/);
});
test('validates range response',async()=>{
 const part=parse(fixture).segments[0];
 context.fetch=async(url,opts)=>{assert.equal(opts.headers.Range,'bytes=20-29');return {ok:true,status:206,headers:{get:()=> 'bytes 20-29/42'},arrayBuffer:async()=>new ArrayBuffer(10)}};
 assert.equal((await context.fetchCmafPart(part)).byteLength,10);
 context.fetch=async()=>({ok:true,status:200,headers:{get:()=>null}});
 await assert.rejects(context.fetchCmafPart(part),/Content-Range/);
});
