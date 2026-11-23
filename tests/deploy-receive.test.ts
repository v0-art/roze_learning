import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';

test('CD loads the prepared image and deploys without building on the server',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'rozephyr-deploy-test-'));
 try{
  const bin=path.join(root,'bin'),base=path.join(root,'server'),source=path.join(root,'source'),log=path.join(root,'calls');
  fs.mkdirSync(bin);fs.mkdirSync(path.join(base,'app'),{recursive:true});fs.mkdirSync(source);fs.writeFileSync(path.join(base,'app','.env.vps'),'synthetic');fs.writeFileSync(path.join(source,'compose.vps.yaml'),'services: {}\n');fs.writeFileSync(path.join(source,'Caddyfile'),'localhost\n');
  const receiver=fs.readFileSync('ops/deploy/receive.sh','utf8');assert.equal((receiver.match(/base=\/opt\/rozephyr/g)||[]).length,1);const script=path.join(root,'receive.sh');fs.writeFileSync(script,receiver.replace('base=/opt/rozephyr',`base='${base}'`));
  fs.writeFileSync(path.join(bin,'docker'),`#!/bin/sh\nprintf '%s\n' "$*" >> "$TEST_CALLS"\nif [ "$1" = load ]; then cat >/dev/null; touch "$TEST_IMAGE"; fi\nif [ "$1" = image ] && [ "$2" = inspect ]; then test -f "$TEST_IMAGE"; fi\n`,{mode:0o700});
  for(const cmd of ['systemctl','curl'])fs.writeFileSync(path.join(bin,cmd),`#!/bin/sh\nprintf '${cmd} %s\n' "$*" >> "$TEST_CALLS"\n`,{mode:0o700});
  const rev='a'.repeat(40),env={...process.env,PATH:`${bin}:${process.env.PATH}`,TEST_CALLS:log,TEST_IMAGE:path.join(root,'image')};
  const forbidden=spawnSync('bash',[script],{env:{...env,SSH_ORIGINAL_COMMAND:'uname -a'},encoding:'utf8'});assert.notEqual(forbidden.status,0);assert.equal(fs.existsSync(log),false);
  const load=spawnSync('bash',[script],{env:{...env,SSH_ORIGINAL_COMMAND:`load ${rev}`},input:gzipSync(Buffer.from('synthetic image')),encoding:'utf8'});assert.equal(load.status,0,load.stderr);
  const bundle=spawnSync('tar',['-czf','-','-C',source,'.']);assert.equal(bundle.status,0);
  const deploy=spawnSync('bash',[script],{env:{...env,SSH_ORIGINAL_COMMAND:`deploy ${rev}`},input:bundle.stdout,encoding:'utf8'});assert.equal(deploy.status,0,deploy.stderr);
  const calls=fs.readFileSync(log,'utf8');assert.match(calls,/systemctl start rozephyr-backup.service/);assert.match(calls,/compose .* up -d --no-build --wait/);assert.doesNotMatch(calls,/compose .* build(?: |$)/m);assert.equal(fs.readlinkSync(path.join(base,'current')),path.join(base,'releases',rev));
  assert.match(fs.readFileSync(path.join(base,'releases',rev,'.compose-cd.yaml'),'utf8'),/ROZEPHYR_RELEASE_IMAGE/);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
