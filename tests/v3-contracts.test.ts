import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import JSZip from 'jszip';import {readV3Content,readV3Result} from '../src/server/v3-contracts';

test('v3 schemas accept supplied examples and both equivalent report transports',async()=>{
 const content=await readV3Content(fs.readFileSync('contracts/rozephyr-v1/examples/content/example_content.zip'));assert.equal(content.entries.length,4);
 const json=await readV3Result(fs.readFileSync('contracts/rozephyr-v1/examples/result/example_report.json'));
 const zip=await readV3Result(fs.readFileSync('contracts/rozephyr-v1/examples/result/example_result.zip'));assert.deepEqual(zip.report,json.report);
});
test('v3 contracts reject invalid reports and unsafe archives',async()=>{
 await assert.rejects(readV3Result(Buffer.from('{"format":"rozephyr-result"}')));
 const missing=new JSZip();missing.file('other.json','{}');await assert.rejects(readV3Result(await missing.generateAsync({type:'nodebuffer'})));
 const unsafe=new JSZip();unsafe.file('../report.json','{}');await assert.rejects(readV3Result(await unsafe.generateAsync({type:'nodebuffer'})));
 const oversized=new JSZip();oversized.file('report.json','x'.repeat(4_000_001));const compressed=await oversized.generateAsync({type:'nodebuffer',compression:'DEFLATE'});assert.ok(compressed.length<100_000);await assert.rejects(readV3Result(compressed),/размер/);
 const many=new JSZip();for(let i=0;i<1001;i++)many.file(`file${i}.txt`,'x');await assert.rejects(readV3Content(await many.generateAsync({type:'nodebuffer'})),/каталог/);
});

test('1.1 schemas keep strict submission identity and reject old versions',async()=>{
 const {validateV3}=await import('../src/server/v3-contracts');
 const result=JSON.parse(fs.readFileSync('contracts/rozephyr-v1/examples/result/example_report.json','utf8'));result.formatVersion='1.1';result.entryControl.homeworkResults=[{homeworkId:'HW1',sourceItemId:'LESSON1',submissionId:'SUB1',status:'checked_with_errors',feedback:'Ошибка'}];validateV3('report-1.1.schema.json',result);
 assert.throws(()=>validateV3('report.schema.json',result));const old={...result,formatVersion:'1.0'};assert.throws(()=>validateV3('report-1.1.schema.json',old));const missing=structuredClone(result);delete missing.entryControl.homeworkResults[0].submissionId;assert.throws(()=>validateV3('report-1.1.schema.json',missing));
 const context={sessionId:'SESSION1',openHomework:[{homeworkId:'HW1',sourceItemId:'LESSON1',sourceSessionId:'SESSION0',itemRevision:1,title:'Task',description:'Condition and criteria',submissionId:'SUB1',answer:' Текст\n🌹 ',submittedAt:'2026-11-24T00:00:00Z'}],mandatoryRechecks:[],relevantSkills:[],priorSummary:''};validateV3('session-context-1.1.schema.json',context);assert.throws(()=>validateV3('session-context.schema.json',context));
});
