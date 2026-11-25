import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {PoolClient} from 'pg';
import {submitV3Homework} from '../src/server/repositories/v3-homework';

function fake({member=true,status='assigned',prior=null as null|{id:string;answer:string;submitted_at:string}}={}){
 const calls:Array<{sql:string;args?:unknown[]}>=[];
 const db={async query(sql:string,args?:unknown[]){calls.push({sql,args});if(sql.includes('FROM course_students'))return {rowCount:member?1:0,rows:member?[{student_id:'s'}]:[]};if(sql.startsWith('SELECT status FROM v3_homework'))return {rowCount:status?1:0,rows:status?[{status}]:[]};if(sql.startsWith('SELECT id,answer'))return {rowCount:prior?1:0,rows:prior?[prior]:[]};if(sql.startsWith('INSERT INTO v3_homework_submissions'))return {rowCount:1,rows:[{submitted_at:'2026-11-24'}]};return {rowCount:0,rows:[]}}} as unknown as PoolClient;
 return {db,calls};
}
const send=(db:PoolClient,answer:unknown)=>submitV3Homework(db,'s','c','lesson','hw',answer);

test('preserves exact answer and scopes submission to student, course and source',async()=>{
 const {db,calls}=fake();const answer='  Пример\n🌹\t ';const result=await send(db,answer);assert.equal(result.duplicate,false);
 const insert=calls.find(c=>c.sql.startsWith('INSERT INTO v3_homework_submissions'));assert.deepEqual(insert?.args?.slice(1),['c','s','lesson','hw',answer]);
 assert.match(calls.find(c=>c.sql.includes('FROM course_students'))!.sql,/role='student'/);assert.equal(calls.at(-1)?.sql,'COMMIT');
});
test('identical retry succeeds without insert; changed retry is a conflict',async()=>{
 const original={id:'old',answer:'  ответ\n',submitted_at:'time'};let f=fake({prior:original});assert.deepEqual(await send(f.db,original.answer),{id:'old',submittedAt:'time',status:'submitted',duplicate:true});assert.ok(!f.calls.some(c=>c.sql.startsWith('INSERT')));
 f=fake({prior:original});await assert.rejects(send(f.db,'ответ'),{code:'CONFLICT'});assert.equal(f.calls.at(-1)?.sql,'ROLLBACK');
});
test('validates Unicode code points, bytes, PostgreSQL text and nonempty input',async()=>{
 const f=fake();for(const value of ['', ' \n ', '\0', '\ud800', '🌹'.repeat(20001)])await assert.rejects(send(f.db,value),{code:'INVALID_INPUT'});assert.equal(f.calls.length,0);
 await send(fake().db,'🌹'.repeat(20000));
});
test('denies non-students, missing or already checked assignments',async()=>{
 for(const options of [{member:false},{status:''},{status:'checked'},{status:'needs_revision'}]){const f=fake(options);await assert.rejects(send(f.db,'answer'));assert.ok(!f.calls.some(c=>c.sql.startsWith('INSERT')));assert.equal(f.calls.at(-1)?.sql,'ROLLBACK');}
});
