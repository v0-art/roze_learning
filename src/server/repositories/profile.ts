import type {PoolClient} from 'pg';
const invalid=()=>Object.assign(new Error('Некорректные данные профиля.'),{code:'INVALID_INPUT'});
export async function getProfile(db:PoolClient,actor:string){
 const result=await db.query('SELECT id,username,display_name,email,avatar_url,(student_tutorial_completed_at IS NOT NULL) AS student_tutorial_completed FROM platform_accounts WHERE id=$1 AND active AND archived_at IS NULL',[actor]);
 if(!result.rowCount)throw Object.assign(new Error('Профиль недоступен.'),{code:'NOT_FOUND'});return result.rows[0];
}
export async function completeStudentTutorial(db:PoolClient,actor:string){
 const result=await db.query(`UPDATE platform_accounts a SET student_tutorial_completed_at=COALESCE(a.student_tutorial_completed_at,now()) WHERE a.id=$1 AND a.active AND a.archived_at IS NULL AND EXISTS (SELECT 1 FROM platform_account_roles r WHERE r.account_id=a.id AND r.role='student' AND r.enabled) RETURNING a.id`,[actor]);
 if(!result.rowCount)throw Object.assign(new Error('Профиль ученика недоступен.'),{code:'NOT_FOUND'});
 return {completed:true};
}
export async function updateProfile(db:PoolClient,actor:string,displayName:unknown,avatarUrl:unknown){
 if(typeof displayName!=='string'||!displayName.trim()||displayName.length>200)throw invalid();
 if(avatarUrl!==undefined&&avatarUrl!==null&&(typeof avatarUrl!=='string'||avatarUrl.length>700000||!/^data:image\/(png|jpeg|webp);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(avatarUrl)))throw invalid();
 const result=avatarUrl===undefined?await db.query('UPDATE platform_accounts SET display_name=$2 WHERE id=$1 AND active AND archived_at IS NULL RETURNING id,username,display_name,email,avatar_url',[actor,displayName.trim()]):await db.query('UPDATE platform_accounts SET display_name=$2,avatar_url=$3 WHERE id=$1 AND active AND archived_at IS NULL RETURNING id,username,display_name,email,avatar_url',[actor,displayName.trim(),avatarUrl]);
 if(!result.rowCount)throw Object.assign(new Error('Профиль недоступен.'),{code:'NOT_FOUND'});return result.rows[0];
}
