import crypto from 'node:crypto';
import type {PoolClient} from 'pg';
import {AccessDenied} from './courses';

const invalid=(message:string)=>Object.assign(new Error(message),{code:'INVALID_INPUT'});
const conflict=()=>Object.assign(new Error('Ответ уже отправлен и не может быть изменён.'),{code:'CONFLICT'});
const missing=()=>Object.assign(new Error('Домашнее задание недоступно.'),{code:'NOT_FOUND'});

/** One immutable submission per assignment; membership and locks are checked server-side. */
export async function submitV3Homework(db:PoolClient,student:string,courseId:string,sourceItemId:string,homeworkId:string,answer:unknown){
 if(typeof answer!=='string'||!answer.trim())throw invalid('Введите ответ на домашнее задание.');
 // PostgreSQL text cannot represent NUL or unpaired UTF-16 surrogates without data loss.
 if(answer.includes('\0')||/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(answer))throw invalid('Ответ содержит недопустимые символы.');
 if([...answer].length>20000||Buffer.byteLength(answer,'utf8')>80000)throw invalid('Ответ должен содержать не более 20 000 символов Unicode и 80 000 байт UTF-8.');
 await db.query('BEGIN');try{
  const membership=await db.query(`SELECT s.student_id FROM course_students s JOIN platform_accounts a ON a.id=s.student_id JOIN platform_account_roles r ON r.account_id=a.id AND r.role='student' AND r.enabled WHERE s.course_id=$1 AND s.student_id=$2 AND s.active AND a.active AND a.archived_at IS NULL FOR UPDATE OF s`,[courseId,student]);
  if(!membership.rowCount)throw new AccessDenied();
  const assignment=await db.query('SELECT status FROM v3_homework WHERE course_id=$1 AND student_id=$2 AND source_item_id=$3 AND id=$4 FOR UPDATE',[courseId,student,sourceItemId,homeworkId]);
  if(!assignment.rowCount)throw missing();
  const prior=await db.query('SELECT id,answer,submitted_at FROM v3_homework_submissions WHERE course_id=$1 AND student_id=$2 AND source_item_id=$3 AND homework_id=$4',[courseId,student,sourceItemId,homeworkId]);
  if(prior.rowCount){if(prior.rows[0].answer!==answer)throw conflict();await db.query('COMMIT');return {id:prior.rows[0].id,submittedAt:prior.rows[0].submitted_at,status:'submitted',duplicate:true};}
  if(!['assigned','pending','not_submitted'].includes(assignment.rows[0].status))throw conflict();
  const id=crypto.randomUUID();
  const inserted=await db.query('INSERT INTO v3_homework_submissions(id,course_id,student_id,source_item_id,homework_id,answer) VALUES($1,$2,$3,$4,$5,$6) RETURNING submitted_at',[id,courseId,student,sourceItemId,homeworkId,answer]);
  await db.query('COMMIT');return {id,submittedAt:inserted.rows[0].submitted_at,status:'submitted',duplicate:false};
 }catch(error){await db.query('ROLLBACK');throw error;}
}
