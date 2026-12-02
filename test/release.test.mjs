import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {sourceProvenance,verifyBuild,sha256} from '../scripts/provenance.mjs';
import {spawnSync} from 'node:child_process';
const readWorkflow=()=>readFile(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
const job=(source,name)=>source.split(`\n  ${name}:\n`)[1]?.split(/\n  [a-z_]+:\n/)[0];

test('tag and test gates lead to ordered, independently scoped release environments',async()=>{
 const source=await readWorkflow();
 const prepare=job(source,'prepare_release'),npm=job(source,'publish_npm'),github=job(source,'publish_github');
 assert.match(source,/node: \[22, 24\]/);assert.match(source,/os: \[ubuntu-latest, windows-latest\]/);
 assert.doesNotMatch(source,/pull_request:|branches:/);assert.match(source,/default: false/);
 assert.match(prepare,/if: startsWith[(]github[.]ref, 'refs\/tags\/'[)] && [(]github[.]event_name == 'push' \|\| inputs[.]publish[)]/);
 assert.match(prepare,/needs: \[test, browser\]/);
 assert.match(npm,/needs: prepare_release/);assert.match(npm,/^    environment: npm-release$/m);
 assert.match(github,/needs: \[prepare_release, publish_npm\]/);assert.match(github,/^    environment: dsh-code-report-release$/m);
 for(const name of ['test','browser','prepare_release'])assert.doesNotMatch(job(source,name),/^    environment:|NPM_AUTOMATION_TOKEN|GH_TOKEN|contents: write/m);
 assert.match(npm,/contents: read/);assert.doesNotMatch(npm,/contents: write|GH_TOKEN|release:github/);
 assert.match(npm,/NODE_AUTH_TOKEN: \$\{\{ secrets[.]NPM_AUTOMATION_TOKEN \}\}/);
 assert.equal((source.match(/secrets[.]NPM_AUTOMATION_TOKEN/g)||[]).length,1);
 assert.ok(npm.indexOf('npm run release:npm')>=0 && npm.indexOf('npm run release:npm')<npm.indexOf('node scripts/verify-published.mjs'));
 assert.match(github,/contents: write/);assert.match(github,/GH_TOKEN: \$\{\{ github[.]token \}\}/);
 assert.match(github,/npm run release:github/);assert.doesNotMatch(github,/NODE_AUTH_TOKEN|release:npm|registry-url/);
 for(const [jobSource,scope] of [[npm,'npm-release'],[github,'dsh-code-report-release']]){
  assert.ok(jobSource.includes('group: '+scope+'-${{ github.ref }}'));assert.match(jobSource,/cancel-in-progress: false/);
 }
});

test('browser gates publishing without replacing the four-matrix package artifact',async()=>{
 const source=await readWorkflow(),browser=job(source,'browser');
 assert.match(browser,/runs-on: ubuntu-latest/);assert.match(browser,/node-version: 24/);
 assert.doesNotMatch(browser,/matrix:|release:npm|release:github|verify:package|npm pack/);
 assert.match(browser,/npm ci --include=dev --ignore-scripts/);
 assert.match(browser,/npx playwright install --with-deps chromium/);assert.match(browser,/npm run test:browser/);
 assert.match(browser,/if: always[(][)]/);assert.match(browser,/actions\/upload-artifact@v4/);
});

test('runner temporary output path is scoped to browser step, never job environment',async()=>{
 const browser=job(await readWorkflow(),'browser');
 const jobContext=browser.split(/^    steps:/m)[0];
 assert.doesNotMatch(jobContext,/runner[.]temp|DSH_BROWSER_OUTPUT/,'runner context is unavailable at jobs.<job>.env');
 assert.match(browser,/^      - run: npm run test:browser\r?\n        env:\r?\n          DSH_BROWSER_OUTPUT: \$\{\{ runner[.]temp \}\}\/dsh-code-report-browser-results$/m);
 assert.match(browser,/^          path: \$\{\{ runner[.]temp \}\}\/dsh-code-report-browser-results$/m);
});

test('both publishers consume the same original attempt-scoped and independently checked artifact',async()=>{
 const source=await readWorkflow(),prepare=job(source,'prepare_release');
 const names=[...source.matchAll(/^          name: (.+)$/gm)].map(match=>match[1]);
 assert.deepEqual(names,['package-${{ matrix.os }}-node-${{ matrix.node }}-attempt-${{ github.run_attempt }}','browser-evidence-${{ github.run_id }}-attempt-${{ github.run_attempt }}','release-${{ github.ref_name }}-${{ github.run_id }}-attempt-${{ github.run_attempt }}']);
 assert.doesNotMatch(source,/overwrite:|deleteArtifact|delete-artifact|merge@/);
 assert.match(prepare,/github[.]paginate[(]github[.]rest[.]actions[.]listWorkflowRunArtifacts/);
 assert.match(prepare,/run_id: context[.]runId, per_page: 100/);
 assert.ok(prepare.includes('artifact-id: ${{ steps.tested-package.outputs.artifact-id }}'));
 assert.ok(prepare.indexOf('artifact-ids:')<prepare.indexOf('sha256sum --check'));
 assert.ok(prepare.indexOf('sha256sum --check')<prepare.indexOf('npm run test:install'));
 for(const name of ['prepare_release','publish_npm','publish_github']){
  const section=job(source,name);
  assert.match(section,/actions: read/);assert.match(section,/node scripts\/verify-tag[.]mjs/);
  assert.match(section,/actions\/download-artifact@v4/);assert.match(section,/sha256sum --check SHA256SUMS[.]txt/);
  assert.doesNotMatch(section,/npm run build|npm run test:browser|npm run verify:package|npm pack/);
  assert.ok(section.includes('run-id: ${{ github.run_id }}'));
  if(name!=='prepare_release'){
   assert.ok(section.includes('artifact-ids: ${{ needs.prepare_release.outputs.artifact-id }}'));
   assert.ok(section.indexOf('Require pinned artifact ID')>=0 && section.indexOf('Require pinned artifact ID')<section.indexOf('actions/download-artifact'));
   assert.doesNotMatch(section,/upload-artifact/);
  }
 }
});

test('release entry script passes Node syntax validation',()=>{const r=spawnSync(process.execPath,['--check','scripts/release.mjs'],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);});
test('npm publish uses explicit local tarball path rather than GitHub shorthand',async()=>{const source=await readFile(new URL('../scripts/release.mjs',import.meta.url),'utf8');assert.ok(source.includes("['publish','./release/'+name"));});
test('tag validator accepts matching stable version and rejects mismatch',async()=>{const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));const file=new URL('../scripts/verify-tag.mjs',import.meta.url);const {fileURLToPath}=await import('node:url');for(const [tag,expected]of [['v'+pkg.version,0],['v999.0.0',1],['main',1]]){const r=spawnSync(process.execPath,[fileURLToPath(file)],{env:{...process.env,GITHUB_REF_NAME:tag},encoding:'utf8'});assert.equal(r.status===0?0:1,expected);}});

async function buildFixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'report-provenance-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 for(const dir of ['src','scripts','dist'])await mkdir(path.join(root,dir));
 for(const [name,text]of Object.entries({'package.json':'{"version":"1.0.0"}','package-lock.json':'{}','index.mjs':'export {};','build.mjs':'// build','scripts/provenance.mjs':'// helper','src/client.jsx':'// source'}))await writeFile(path.join(root,name),text);
 const provenance=await sourceProvenance(root);
 const client='window.__ModuleLoader__.load({id:"fixture",buildInfo:'+JSON.stringify({version:provenance.version,sourceHash:provenance.sourceHash})+',factory(){return {apply(){}}}});';
 await writeFile(path.join(root,'dist/client.js'),client);
 await writeFile(path.join(root,'dist/build-provenance.json'),JSON.stringify({...provenance,clientHash:sha256(client)}));
 return root;
}
test('provenance accepts exact input and client hashes without absolute paths',async t=>{
 const root=await buildFixture(t),result=await verifyBuild(root);
 assert.equal(result.version,'1.0.0');assert.ok(!JSON.stringify(result).includes(root));
});
test('provenance rejects same-version source changes and modified client bytes',async t=>{
 const stale=await buildFixture(t);await writeFile(path.join(stale,'src/client.jsx'),'// edited same version');
 await assert.rejects(verifyBuild(stale),/Stale build inputs/);
 const changed=await buildFixture(t);await writeFile(path.join(changed,'dist/client.js'),'// corrupted');
 await assert.rejects(verifyBuild(changed),/Client bytes/);
});
test('provenance rejects mismatched embedded version even when manifest hash matches bytes',async t=>{
 const root=await buildFixture(t),file=path.join(root,'dist/build-provenance.json');
 const provenance=JSON.parse(await readFile(file,'utf8'));
 const client='window.__ModuleLoader__.load({buildInfo:{version:"0.0.0",sourceHash:"'+provenance.sourceHash+'"},factory(){}});';
 await writeFile(path.join(root,'dist/client.js'),client);provenance.clientHash=sha256(client);await writeFile(file,JSON.stringify(provenance));
 await assert.rejects(verifyBuild(root),/Embedded client version/);
});
