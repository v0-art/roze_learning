import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import {parse} from 'dotenv';
import pg from 'pg';
import JSZip from 'jszip';
import {createCourse} from '../src/server/repositories/courses';
import {readV3Content} from '../src/server/v3-contracts';
import {createRelationalApi} from '../src/server/relational-api';
import {applyRelationalMigrations} from '../src/server/relational-migrations';
import {createAccountSession} from '../src/server/repositories/sessions';

test('migration 026 preserves historical records and submission API isolates ownership',{timeout:60000},async()=>{
 const cfg=parse(fs.readFileSync(process.env.NEXUS_TEST_POSTGRES_CONFIG||'.env.postgres'));
 const host=process.env.NEXUS_TEST_POSTGRES_HOST||'127.0.0.1',port=Number(process.env.NEXUS_TEST_POSTGRES_PORT||'55432');
 const admin=new pg.Client({host,port,user:cfg.POSTGRES_USER,password:cfg.POSTGRES_PASSWORD,database:cfg.POSTGRES_DB});await admin.connect();
 const name='nexus_hw_upgrade_'+crypto.randomBytes(5).toString('hex');await admin.query(`CREATE DATABASE "${name}"`);
 const pool=new pg.Pool({host,port,user:cfg.POSTGRES_USER,password:cfg.POSTGRES_PASSWORD,database:name});const db=await pool.connect();let server:ReturnType<ReturnType<typeof express>['listen']>|undefined;
 try{
  const migrations=fs.readdirSync('db').filter(f=>/^0(0[2-9]|1[0-9]|2[0-5])_.*\.sql$/.test(f)).sort();assert.equal(migrations.length,24);
  await db.query('CREATE TABLE relational_schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
  for(const file of migrations){const sql=fs.readFileSync(`db/${file}`,'utf8');await db.query(sql);await db.query('INSERT INTO relational_schema_migrations(name,checksum) VALUES($1,$2)',[file,crypto.createHash('sha256').update(sql).digest('hex')])}
  await db.query("INSERT INTO platform_accounts(id,username,display_name) VALUES('m','mentor','Mentor'),('s','student','Student'),('other','other','Other')");
  await db.query("INSERT INTO platform_account_roles(account_id,role) VALUES('m','mentor'),('s','student'),('other','student')");
  await createCourse(db,'m','c1','Course');await db.query("INSERT INTO course_students(course_id,student_id) VALUES('c1','s'),('c1','other')");
  const zip=await JSZip.loadAsync(fs.readFileSync('contracts/rozephyr-v1/examples/content/example_content.zip'));
  const manifest=JSON.parse(await zip.file('manifest.json')!.async('string'));manifest.entries.push({id:'REG-3',kind:'regulation',path:'reg.json'});zip.file('manifest.json',JSON.stringify(manifest));zip.file('reg.json',JSON.stringify({id:'REG-3',kind:'regulation',title:'Regulation',version:1,status:'draft',content:{textPath:'reg.md'}}));zip.file('reg.md','Synthetic regulation');
  // The live importer requires schema 028; seed historical 025 records directly
  // from the original 1.0 fixture instead of running current code on old schema.
  const pack=await readV3Content(await zip.generateAsync({type:'nodebuffer'}));for(const entry of pack.entries){await db.query('INSERT INTO v3_content_entities(course_id,id,kind) VALUES($1,$2,$3)',['c1',entry.id,entry.kind]);await db.query('INSERT INTO v3_content_revisions(course_id,entity_id,revision,kind,content,assets,content_sha256,author_id) VALUES($1,$2,1,$3,$4,$5,$6,$7)',['c1',entry.id,entry.kind,JSON.stringify(entry.value),JSON.stringify(entry.assets),entry.hash,'m']);await db.query('UPDATE v3_content_entities SET published_revision=1 WHERE course_id=$1 AND id=$2',['c1',entry.id]);}
  const oldArchive=fs.readFileSync('contracts/rozephyr-v1/examples/session/example_session.zip'),session={id:'historical-session'};await db.query("INSERT INTO v3_sessions(id,course_id,student_id,item_id,item_kind,item_revision,regulation_id,regulation_revision,attempt_number,context,package_bytes,package_sha256) VALUES($1,'c1','s','M01-T01-U01','lesson',1,'REG-3',1,1,'{}',$2,$3)",[session.id,oldArchive,crypto.createHash('sha256').update(oldArchive).digest()]);
  await db.query("INSERT INTO v3_homework(course_id,student_id,source_item_id,id,title,description,status) VALUES('c1','s','M01-T01-U01','hw','Title','Condition and criteria','assigned')");
  await db.query("INSERT INTO v3_homework(course_id,student_id,source_item_id,id,title,description,status) VALUES('c1','s','M01-T01-U01','historic-checked','Old','Old condition','checked')");
  await db.query("INSERT INTO v3_reports(session_id,report,original_report_bytes,transport_bytes,report_sha256) VALUES($1,$2,$3,$3,$4)",[session.id,JSON.stringify({historical:true}),Buffer.from('historical report'),crypto.createHash('sha256').update('historical report').digest()]);
  const before=(await db.query('SELECT package_bytes FROM v3_sessions WHERE id=$1',[session.id])).rows[0].package_bytes;
  assert.equal(await applyRelationalMigrations(db),3);assert.equal(await applyRelationalMigrations(db),0);
  const historical=await db.query("SELECT status,source_session_id FROM v3_homework WHERE id='hw'");assert.deepEqual(historical.rows,[{status:'assigned',source_session_id:null}]);
  assert.deepEqual((await db.query("SELECT status,source_session_id FROM v3_homework WHERE id='historic-checked'")).rows,[{status:'checked',source_session_id:null}]);assert.equal((await db.query('SELECT count(*)::int AS n FROM v3_homework_submissions')).rows[0].n,0);
  assert.deepEqual((await db.query('SELECT package_bytes FROM v3_sessions WHERE id=$1',[session.id])).rows[0].package_bytes,before);
  assert.equal((await db.query('SELECT original_report_bytes FROM v3_reports WHERE session_id=$1',[session.id])).rows[0].original_report_bytes.toString(),'historical report');
  await assert.rejects(db.query("INSERT INTO v3_homework(course_id,student_id,source_item_id,id,title,description,status,source_session_id) VALUES('c1','other','M01-T01-U01','bad','a','b','assigned',$1)",[session.id]),{code:'23503'});
  const tokens:Record<string,string>={};for(const actor of ['s','other','m'])tokens[actor]=await createAccountSession(db,actor);
  const app=express();app.use('/api',express.json(),createRelationalApi(pool,{cookieName:'test_session',cookiePath:'/api'}));
  server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server!.once('listening',resolve));const address=server.address();assert.ok(address&&typeof address==='object');
  const origin=`http://127.0.0.1:${address.port}`,endpoint=`${origin}/api/courses/c1/items-v3/M01-T01-U01/homework/hw/submission`;
  const post=(actor:string,answer:string)=>fetch(endpoint,{method:'POST',headers:{'content-type':'application/json',origin,cookie:`test_session=${tokens[actor]}`},body:JSON.stringify({answer})});
  assert.equal((await post('other','secret')).status,404);assert.equal((await post('m','secret')).status,403);assert.equal((await post('s','  ')).status,400);assert.equal((await post('s','🌹'.repeat(20001))).status,400);
  const answer='  Unicode 🌹\nend  ';const responses=await Promise.all([post('s',answer),post('s',answer),post('s',answer)]);assert.deepEqual(responses.map(r=>r.status),[200,200,200]);const results=await Promise.all(responses.map(r=>r.json())) as any[];assert.equal(new Set(results.map(x=>x.id)).size,1);assert.equal(results.filter(x=>x.duplicate).length,2);
  await db.query("INSERT INTO v3_homework(course_id,student_id,source_item_id,id,title,description,status,source_session_id) VALUES('c1','s','M01-T01-U01','max','Max','Condition','assigned',$1)",[session.id]);
  const maxResponse=await fetch(endpoint.replace('/hw/','/max/'),{method:'POST',headers:{'content-type':'application/json',origin,cookie:`test_session=${tokens.s}`},body:JSON.stringify({answer:'🌹'.repeat(20000)})});assert.equal(maxResponse.status,200);
  assert.equal((await post('s','changed')).status,409);assert.equal((await db.query("SELECT answer FROM v3_homework_submissions WHERE homework_id='hw'")).rows[0].answer,answer);
  await assert.rejects(db.query("INSERT INTO v3_homework_submissions(id,course_id,student_id,source_item_id,homework_id,answer) VALUES('second','c1','s','M01-T01-U01','hw','x')"),{code:'23505'});
 }finally{if(server)await new Promise<void>(resolve=>server!.close(()=>resolve()));db.release();await pool.end();await admin.query(`DROP DATABASE "${name}"`);await admin.end()}
});
