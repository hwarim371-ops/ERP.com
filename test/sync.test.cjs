const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
const coreSource = html.match(/var ErpCore = \(\(\) => \{[\s\S]+?(?=<\/script>)/)[0];
const hookSource = html.match(/function useLedgerCloud\(url\)[\s\S]+?(?=function ErpWindow)/)[0];
const sandbox = { crypto:webcrypto, module:{} };
vm.runInNewContext(coreSource,sandbox);
const core = sandbox.module.exports;
const entry = (id,amount) => ({
  id, transactionId:id, accountId:'site', amount, label:id, vatMode:'included', transactionDate:'2026-10-15',
});
const source = entry('bill',100000);
const other = entry('other',20000);
const ledger = (...blocks) => core.normalizeSnapshot({accountsData:[{id:'site'}],blocks,syncId:'base'});
const split = (base,amount) => ({...base, blocks:core.splitItem(base.blocks,'bill',amount)});
const balances = data => core.totals(data.blocks);
const choose = (base,mine,server,choice) => {
  const preview = core.mergeSnapshots(base,mine,server);
  assert.equal(preview.conflicts.length,1);
  assert.match(preview.details[0].path,/allocation$/);
  const resolved = core.mergeSnapshots(base,mine,server,{[preview.details[0].path]:choice});
  assert.equal(resolved.conflicts.length,0);
  return resolved.snapshot;
};

test('concurrent equal and unequal splits never double-count the new portion, preserving unrelated edits', () => {
  for (const portion of [30000,40000]) {
    const base = ledger(source,other);
    const mine = split(base,30000), server = split(base,portion);
    server.blocks.find(b=>b.id==='other').label = 'revised name';
    const original = JSON.stringify([base,mine,server]);
    for (const choice of ['mine','server']) {
      const data = choose(base,mine,server,choice);
      assert.equal(data.blocks.length,3);
      assert.equal(data.blocks.find(b=>b.id==='other').label,'revised name');
      assert.equal(data.blocks.find(b=>b.splitFrom==='bill').amount, choice==='mine'?30000:portion);
      assert.equal(balances(data).balance,120000);
      assert.equal(balances(data).calculatedVat,balances(base).calculatedVat);
    }
    assert.equal(JSON.stringify([base,mine,server]),original);
  }
});

test('nested partial payments are an atomic choice and cannot create two outgoing transfers', () => {
  const base = ledger({...entry('group',0),subItems:[{...entry('bill',-100000),isPlanned:true}]});
  const pay = amount => ({...base, blocks:core.replaceItem(base.blocks,'bill',bill=>
    core.settlePart(bill,amount,'2026-10-16').subItems)});
  const mine = pay(30000), server = pay(30000);
  const summary = balances(choose(base,mine,server,'server'));
  assert.equal(summary.expense,30000);
  assert.equal(summary.payable,70000);
});

test('choosing a deletion also drops derived portions, including a second split', () => {
  const base = ledger(source,other), mine = split(base,30000);
  mine.blocks = core.splitItem(mine.blocks,mine.blocks.find(row=>row.splitFrom).id,10000);
  const server = ledger(other);
  assert.equal(balances(choose(base,mine,server,'server')).balance,20000);
  assert.equal(balances(choose(base,mine,server,'mine')).balance,120000);
});

test('independent changes still merge without a conflict', () => {
  const base = ledger(source,other), mine = split(base,30000);
  const server = {...base,blocks:core.splitItem(base.blocks,'other',5000)};
  const merged = core.mergeSnapshots(base,mine,server);
  assert.equal(merged.conflicts.length,0);
  assert.equal(merged.snapshot.blocks.length,4);
  assert.equal(balances(merged.snapshot).balance,120000);
});

test('incomplete collections cannot become an empty ledger, but explicit empty lists remain valid', () => {
  for (const input of [null,{}, {accountsData:[]},{blocks:[]},{accountsData:[],blocks:null}]) {
    assert.throws(()=>core.normalizeSnapshot(input),/목록이 누락/);
  }
  assert.equal(core.validate(core.normalizeSnapshot({accountsData:[],blocks:[]})),true);
});

// Run the real synchronization hook with synchronous state slots and isolated fake services.
function client() {
  const slots = [];
  let index = 0;
  const slot = initial => {
    const i = index++;
    if (!slots[i]) slots[i] = {current:initial};
    return slots[i];
  };
  const React = {
    useEffect:()=>{},
    useState(initial) {const ref=slot(initial);return [ref.current,value=>{ref.current=value;}];},
    useRef:slot,
  };
  const requests = [];
  const services = {
    local:async action=>action==='list'?[]:undefined,
    ready:async()=>({requiresAuth:false, accessMode:'shared'}),
    error:message=>new Error(message),
    request:async (url,action,args)=>{
      requests.push({action,args});
      if (action==='read') return {snapshot:ledger(source)};
      if (action==='save') return {status:'success',receipt:args.snapshot.syncId,snapshot:args.snapshot};
      throw new Error('Unexpected operation');
    },
  };
  const ctx = {React, ErpCore:core, ErpServices:services, window:{name:''}, crypto:webcrypto,
    clearTimeout(){},setTimeout(){}};
  vm.runInNewContext(hookSource,ctx);
  const render = () => {index=0;return ctx.useLedgerCloud('mock');};
  return {render, services, requests};
}

test('a malformed save receipt does not acknowledge the draft and a retry reuses the same ID', async () => {
  const {render,services,requests} = client();
  await render().connect();
  render().update('blocks',[other]);
  const regular = services.request;
  services.request = async (...args) => {
    const reply = await regular(...args);
    if (args[1]==='save') reply.snapshot = ledger({...other,accountId:'missing-site'});
    return reply;
  };
  await assert.rejects(render().save(),/ORPHAN_BLOCK/);
  assert.equal(render().dirty,true);
  assert.equal(render().data.blocks[0].id,'other');
  assert.equal(render().base.blocks[0].id,'bill');
  services.request = regular;
  await render().save();
  const saved = requests.filter(row=>row.action==='save');
  assert.equal(saved.length,2);
  assert.equal(saved[0].args.snapshot.syncId,saved[1].args.snapshot.syncId);
  assert.equal(render().dirty,false);
});

test('restore cannot overwrite a newer edit or overlap a save during local backup', async () => {
  const {render,requests} = client();
  await render().connect();
  const restoring = render().restore(ledger(other));
  assert.equal(render().busy,'restore');
  render().update('blocks',[entry('new',42000)]);
  await render().save();
  await assert.rejects(restoring,/현재 수정본을 유지/);
  assert.equal(render().data.blocks[0].id,'new');
  assert.equal(requests.length,1);
  assert.equal(render().busy,'');
  await render().restore(ledger(other));
  assert.equal(render().data.blocks[0].id,'other');
  assert.equal(render().dirty,true);
});

test('editing while a conflict choice is being backed up retains the newest draft', async () => {
  const {render,services} = client();
  await render().connect();
  render().update('blocks',ledger(entry('bill',20000)).blocks);
  services.request = async () => ({snapshot:ledger(entry('bill',30000))});
  await render().save();
  const {conflict} = render();
  const resolving = render().resolveConflict({[conflict.details[0].path]:'server'});
  render().update('blocks',ledger(entry('bill',40000)).blocks);
  await assert.rejects(resolving,/현재 수정본을 유지/);
  assert.equal(render().data.blocks[0].amount,40000);
  await render().save();
  await render().resolveConflict({[render().conflict.details[0].path]:'server'});
  assert.equal(render().data.blocks[0].amount,30000);
  assert.equal(render().dirty,false);
});

test('a missing transaction list stops a save before any write is attempted', async () => {
  const {render,services} = client();
  await render().connect();
  render().update('blocks',[entry('bill',50000)]);
  const operations = [];
  services.request = async (url,action) => {
    operations.push(action);
    return {snapshot:{accountsData:[{id:'site'}]}};
  };
  await assert.rejects(render().save(),/거래 목록이 누락/);
  assert.deepEqual(operations,['read']);
  assert.equal(render().data.blocks[0].amount,50000);
  assert.equal(render().dirty,true);
});
