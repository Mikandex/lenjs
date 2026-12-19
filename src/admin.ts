import './runtime.js';
import { cpus, totalmem, freemem } from 'node:os';
import { Router, LenJS } from './app.js';
import { HttpError } from './errors.js';
import type { Authenticator } from './security.js';
import type { RequestContext } from './context.js';
import type { Entity } from './db/index.js';
import type { SQLiteDatabase } from './db/index.js';
import type { MongoDatabase } from './mongodb.js';
import type { AsyncDatabase } from './db/async.js';
import type { UserService, PublicUser } from './auth.js';
interface AdminIdentity {
  isStaff?: boolean;
  isSuperuser?: boolean;
  permissions?: Record<string, string[]>;
}
interface Registration {
  name: string;
  entity: typeof Entity;
  database: SQLiteDatabase | AsyncDatabase | MongoDatabase;
  fields: string[];
  readonly: string[];
}
const sites = new WeakMap<LenJS, AdminSite>();
const privateField =
  /(password|secret|token|api.?key|key.?digest|credential|salt|permissions|isSuperuser|isStaff|roles)/i;
export class AdminSite {
  private readonly models = new Map<string, Registration>();
  private app?: LenJS;
  private cpu = process.cpuUsage();
  private sample = performance.now();
  constructor(
    private readonly options: {
      auth: Authenticator;
      enabled?: boolean;
      monitoring?: boolean;
      path?: string;
      allowedOrigins?: string[];
      users?: UserService;
    },
  ) {}
  register(
    entity: typeof Entity,
    database: SQLiteDatabase | AsyncDatabase | MongoDatabase,
    options: {
      name?: string;
      fields: string[];
      readonly?: string[];
      exclude?: string[];
    },
  ): this {
    const name = options.name ?? entity.table;
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) || this.models.has(name))
      throw new Error('Invalid or duplicate admin model name');
    const fields = options.fields.filter(
      (field) => !privateField.test(field) && !options.exclude?.includes(field),
    );
    for (const field of fields)
      if (!Object.hasOwn(entity.columns, field))
        throw new Error(`Unknown admin field ${field}`);
    if (!fields.length)
      throw new Error('Admin model needs explicit non-sensitive fields');
    this.models.set(name, {
      name,
      entity,
      database,
      fields: [...new Set(fields)],
      readonly: options.readonly ?? [],
    });
    return this;
  }
  private registrations(): Map<string, Registration> {
    const records = new Map(this.models);
    for (const mount of this.app?.mountedApplications ?? []) {
      const child = mount.app.admin ?? sites.get(mount.app);
      if (!child) continue;
      for (const [name, model] of child.models) {
        const key = `${mount.app.projectName}:${name}`;
        if (records.has(key))
          throw new Error('Duplicate mounted admin model key');
        records.set(key, { ...model, name: key });
      }
    }
    return records;
  }
  private identity(context: RequestContext): AdminIdentity {
    const user = context.user as AdminIdentity | null;
    if (!user || (!user.isStaff && !user.isSuperuser))
      throw new HttpError(403, 'Admin access required');
    return user;
  }
  private permit(context: RequestContext, model: string, action: string) {
    const user = this.identity(context);
    if (!user.isSuperuser && !user.permissions?.[model]?.includes(action))
      throw new HttpError(403, 'Admin permission denied');
  }
  private entry(context: RequestContext, action: string): Registration {
    const name = String(context.params.model),
      entry = this.registrations().get(name);
    if (!entry) throw new HttpError(404, 'Admin model not found');
    this.permit(context, name, 'view');
    this.permit(context, name, action);
    return entry;
  }
  private output(entry: Registration, row: Record<string, unknown>) {
    return Object.fromEntries(
      ['id', ...entry.fields]
        .filter((field) => Object.hasOwn(row, field))
        .map((field) => [field, row[field]]),
    );
  }
  private mutation(context: RequestContext) {
    const origin = context.request.headers.get('origin');
    const allowed = this.options.allowedOrigins ?? [
      new URL(context.request.url).origin,
    ];
    if (
      context.request.headers.get('x-lenjs-admin') !== '1' ||
      (origin && !allowed.includes(origin)) ||
      (!origin &&
        context.request.headers.get('sec-fetch-site') === 'cross-site')
    )
      throw new HttpError(403, 'Admin request origin rejected');
  }
  install(app: LenJS): this {
    this.app = app;
    app.admin = this;
    sites.set(app, this);
    if (this.options.enabled === false) return this;
    const router = new Router({ prefix: this.options.path ?? '/admin' }),
      auth = this.options.auth;
    const secured = { auth, includeInSchema: false };
    router.get(
      '/',
      { auth: null, includeInSchema: false },
      () =>
        new Response(adminHTML(this.options.path ?? '/admin'), {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          },
        }),
    );
    router.get('/api/models', secured, (context) => {
      const user = this.identity(context);
      return {
        models: [...this.registrations()]
          .filter(
            ([name]) =>
              user.isSuperuser || user.permissions?.[name]?.includes('view'),
          )
          .map(([name, entry]) => ({
            name,
            fields: entry.fields,
            readonly: entry.readonly,
            permissions: user.isSuperuser
              ? ['view', 'read', 'write', 'delete']
              : (user.permissions?.[name] ?? []),
          })),
        superuser: !!user.isSuperuser,
        accounts: !!user.isSuperuser && !!this.options.users,
        monitoring: !!user.isSuperuser && !!this.options.monitoring,
      };
    });
    router.get('/api/models/:model', secured, async (context) => {
      const entry = this.entry(context, 'read');
      const limit = Number(context.query.limit ?? 20),
        offset = Number(context.query.offset ?? 0);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        throw new HttpError(400, 'Invalid pagination');
      const repository = entry.database.repository(entry.entity);
      const rows = await repository.all({}, { limit, offset });
      return {
        data: rows.map((row) => this.output(entry, row)),
        total: await repository.count(),
        fields: entry.fields,
        readonly: entry.readonly,
      };
    });
    router.get('/api/models/:model/:id', secured, async (context) => {
      const entry = this.entry(context, 'read'),
        id = Number(context.params.id);
      if (!Number.isSafeInteger(id))
        throw new HttpError(400, 'Invalid record id');
      const row = await entry.database.repository(entry.entity).findById(id);
      if (!row) throw new HttpError(404, 'Record not found');
      return this.output(entry, row);
    });
    router.patch('/api/models/:model/:id', secured, async (context) => {
      this.mutation(context);
      const entry = this.entry(context, 'write'),
        id = Number(context.params.id);
      if (!Number.isSafeInteger(id))
        throw new HttpError(400, 'Invalid record id');
      if (
        context.request.headers.get('content-type')?.split(';')[0] !==
          'application/json' ||
        !context.body ||
        typeof context.body !== 'object' ||
        Array.isArray(context.body)
      )
        throw new HttpError(415, 'Expected a JSON object');
      const data = context.body as Record<string, unknown>;
      if (
        !Object.keys(data).length ||
        Object.keys(data).some(
          (field) =>
            field === 'id' ||
            !entry.fields.includes(field) ||
            entry.readonly.includes(field) ||
            privateField.test(field),
        )
      )
        throw new HttpError(422, 'Field is not editable');
      const row = await entry.database
        .repository(entry.entity)
        .update(id, data);
      if (!row) throw new HttpError(404, 'Record not found');
      return this.output(entry, row);
    });
    router.delete(
      '/api/models/:model/:id',
      { ...secured, status: 204 },
      async (context) => {
        this.mutation(context);
        const entry = this.entry(context, 'delete'),
          id = Number(context.params.id);
        if (!Number.isSafeInteger(id))
          throw new HttpError(400, 'Invalid record id');
        if (!(await entry.database.repository(entry.entity).delete(id)))
          throw new HttpError(404, 'Record not found');
      },
    );
    if (this.options.monitoring)
      router.get(
        '/api/monitor',
        { ...secured, throttle: { ip: '60/minute' } },
        (context) => {
          if (!this.identity(context).isSuperuser)
            throw new HttpError(403, 'Superadmin required');
          const now = performance.now(),
            cpu = process.cpuUsage(),
            elapsed = Math.max(1, now - this.sample);
          const cpuPercent =
            ((cpu.user - this.cpu.user + (cpu.system - this.cpu.system)) /
              (elapsed * 1000)) *
            100;
          this.cpu = cpu;
          this.sample = now;
          const memory = process.memoryUsage();
          return {
            pid: process.pid,
            uptime: process.uptime(),
            cpuPercent,
            logicalCPUs: cpus().length,
            rss: memory.rss,
            heapUsed: memory.heapUsed,
            systemMemory: totalmem(),
            systemMemoryUsed: totalmem() - freemem(),
          };
        },
      );
    if (this.options.users) {
      router.get('/api/accounts', secured, async (context) => {
        if (!this.identity(context).isSuperuser)
          throw new HttpError(403, 'Superadmin required');
        return { data: await this.options.users!.listAdmins() };
      });
      router.post(
        '/api/accounts',
        { ...secured, status: 201 },
        async (context) => {
          this.mutation(context);
          if (!this.identity(context).isSuperuser)
            throw new HttpError(403, 'Superadmin required');
          const input = context.body as Record<string, unknown>;
          if (
            !input ||
            typeof input.username !== 'string' ||
            typeof input.password !== 'string'
          )
            throw new HttpError(422, 'Expected username and password');
          return this.options.users!.createAdmin({
            username: input.username,
            password: input.password,
            ...(typeof input.email === 'string' ? { email: input.email } : {}),
            superuser: input.isSuperuser === true,
          });
        },
      );
      router.patch('/api/accounts/:id', secured, async (context) => {
        this.mutation(context);
        if (!this.identity(context).isSuperuser)
          throw new HttpError(403, 'Superadmin required');
        const input = context.body as Record<string, unknown>;
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          Object.keys(input).some(
            (key) => !['isActive', 'isSuperuser', 'permissions'].includes(key),
          )
        )
          throw new HttpError(422, 'Invalid admin update');
        const data: {
          isActive?: boolean;
          isSuperuser?: boolean;
          permissions?: Record<string, string[]>;
        } = {};
        for (const key of ['isActive', 'isSuperuser'] as const)
          if (Object.hasOwn(input, key)) {
            if (typeof input[key] !== 'boolean')
              throw new HttpError(422, 'Expected boolean');
            data[key] = input[key];
          }
        if (Object.hasOwn(input, 'permissions')) {
          if (
            !input.permissions ||
            typeof input.permissions !== 'object' ||
            Array.isArray(input.permissions)
          )
            throw new HttpError(422, 'Invalid permissions');
          const permissions = input.permissions as Record<string, unknown>;
          for (const [model, actions] of Object.entries(permissions))
            if (
              !this.registrations().has(model) ||
              !Array.isArray(actions) ||
              actions.some(
                (action) =>
                  !['view', 'read', 'write', 'delete'].includes(action),
              )
            )
              throw new HttpError(422, 'Invalid model permissions');
          data.permissions = permissions as Record<string, string[]>;
        }
        return this.options.users!.updateAdmin(Number(context.params.id), data);
      });
    }
    app.includeRouter(router);
    return this;
  }
}
function adminHTML(path: string): string {
  const base = JSON.stringify(path.replace(/\/$/, '')).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>LenJS Admin</title><style>body{font:16px system-ui;margin:0;background:#f5f7fb;color:#172033}header{background:#172033;color:white;padding:24px}main{max-width:1100px;margin:24px auto;padding:20px}input,button,select,textarea{font:inherit;padding:10px;margin:4px;border:1px solid #b5bfd0;border-radius:6px}button{cursor:pointer;background:#e5edff}table{border-collapse:collapse;width:100%;background:white}th,td{padding:12px;text-align:left;border-bottom:1px solid #ddd}pre{white-space:pre-wrap}#message{color:#a22}textarea{width:95%;min-height:140px}</style></head><body><header><h1>LenJS Admin</h1><p>Explicit models, permissions and operational metrics</p></header><main><form id="login"><input id="username" placeholder="Username" autocomplete="username" required><input id="password" type="password" placeholder="Password" autocomplete="current-password" required><button>Sign in</button></form><p id="message" role="status"></p><section id="panel" hidden><button id="logout">Sign out</button><select id="models"></select><button id="refresh">Refresh</button><button id="monitor" hidden>Resource monitor</button><button id="accounts" hidden>Admin accounts</button><p id="page"></p><div id="table"></div><button id="previous">Previous</button><button id="next">Next</button><section id="editor" hidden><h2>Edit record</h2><p>Readonly and credential fields cannot be changed here.</p><textarea id="data"></textarea><button id="save">Save changes</button><button id="remove">Delete record</button></section><canvas id="chart" width="600" height="160" hidden></canvas><pre id="metrics"></pre><section id="accountsPanel" hidden><h2>Admin accounts</h2><div id="accountsList"></div><form id="accountCreate"><input id="accountName" placeholder="Username" required><input id="accountPassword" type="password" placeholder="New password" minlength="8" required autocomplete="new-password"><label><input id="accountSuper" type="checkbox">Superuser</label><button>Create account</button></form><p>Select an account to change active status, superuser status or model permissions.</p><textarea id="accountData" hidden></textarea><button id="accountSave" hidden>Save account</button></section></section></main><script>
const base=${base};let authorization='',offset=0,editing=null,monitorTimer=null;const el=id=>document.getElementById(id),message=text=>el('message').textContent=text;
async function api(path,options={}){const response=await fetch(base+'/api'+path,{...options,headers:{authorization,'content-type':'application/json','x-lenjs-admin':'1',...(options.headers||{})}});if(!response.ok){const data=await response.json();throw new Error(data.error||'Request failed');}return response.status===204?null:response.json();}
async function list(){try{const name=el('models').value;if(!name)return;const result=await api('/models/'+encodeURIComponent(name)+'?limit=20&offset='+offset);el('page').textContent='Records '+(result.data.length?offset+1:0)+'–'+(offset+result.data.length)+' of '+result.total;const table=document.createElement('table'),head=document.createElement('tr');for(const field of ['id',...result.fields]){const cell=document.createElement('th');cell.textContent=field;head.append(cell);}table.append(head);for(const row of result.data){const tr=document.createElement('tr');for(const field of ['id',...result.fields]){const td=document.createElement('td');td.textContent=typeof row[field]==='object'?JSON.stringify(row[field]):String(row[field]??'');tr.append(td);}tr.onclick=()=>{editing={name,id:row.id};const data=Object.fromEntries(Object.entries(row).filter(([key])=>key!=='id'&&!result.readonly.includes(key)));el('data').value=JSON.stringify(data,null,2);el('editor').hidden=false;};table.append(tr);}el('table').replaceChildren(table);message('');}catch(error){message(error.message);}}
el('login').onsubmit=async event=>{event.preventDefault();try{authorization='Basic '+btoa(unescape(encodeURIComponent(el('username').value+':'+el('password').value)));el('password').value='';const result=await api('/models');el('models').replaceChildren(...result.models.map(model=>{const option=document.createElement('option');option.value=model.name;option.textContent=model.name;return option;}));el('monitor').hidden=!result.monitoring;el('accounts').hidden=!result.accounts;el('panel').hidden=false;el('login').hidden=true;await list();}catch(error){authorization='';message(error.message);}};
el('logout').onclick=()=>{authorization='';el('panel').hidden=true;el('login').hidden=false;el('table').replaceChildren();el('data').value='';if(monitorTimer)clearInterval(monitorTimer);el('accountsPanel').hidden=true;el('accountsList').replaceChildren();el('accountData').value='';el('accountPassword').value='';};el('refresh').onclick=list;el('models').onchange=()=>{offset=0;el('editor').hidden=true;list();};el('previous').onclick=()=>{offset=Math.max(0,offset-20);list();};el('next').onclick=()=>{offset+=20;list();};el('save').onclick=async()=>{if(!editing)return;try{await api('/models/'+encodeURIComponent(editing.name)+'/'+editing.id,{method:'PATCH',body:JSON.stringify(JSON.parse(el('data').value))});el('editor').hidden=true;await list();}catch(error){message(error.message);}};el('remove').onclick=async()=>{if(!editing||!confirm('Permanently delete this record?'))return;try{await api('/models/'+encodeURIComponent(editing.name)+'/'+editing.id,{method:'DELETE'});el('editor').hidden=true;await list();}catch(error){message(error.message);}};
let accountId=null;async function accounts(){const result=await api('/accounts');el('accountsList').replaceChildren(...result.data.map(account=>{const button=document.createElement('button');button.textContent=account.username+(account.isSuperuser?' (superuser)':'')+(account.isActive?'':' (inactive)');button.onclick=()=>{accountId=account.id;el('accountData').value=JSON.stringify({isActive:account.isActive,isSuperuser:account.isSuperuser,permissions:account.permissions},null,2);el('accountData').hidden=false;el('accountSave').hidden=false;};return button;}));}el('accounts').onclick=async()=>{try{el('accountsPanel').hidden=false;await accounts();}catch(error){message(error.message);}};el('accountCreate').onsubmit=async event=>{event.preventDefault();try{await api('/accounts',{method:'POST',body:JSON.stringify({username:el('accountName').value,password:el('accountPassword').value,isSuperuser:el('accountSuper').checked})});el('accountPassword').value='';el('accountName').value='';await accounts();}catch(error){message(error.message);}};el('accountSave').onclick=async()=>{try{if(accountId===null)return;await api('/accounts/'+accountId,{method:'PATCH',body:JSON.stringify(JSON.parse(el('accountData').value))});await accounts();message('Account updated');}catch(error){message(error.message);}};
const samples=[];function chart(data){samples.push(data);if(samples.length>60)samples.shift();const canvas=el('chart');canvas.hidden=false;const ctx=canvas.getContext('2d');ctx.clearRect(0,0,600,160);ctx.font='12px system-ui';ctx.fillStyle='#172033';ctx.fillText('CPU (blue) and RAM (green), percent',10,15);for(const [color,get]of [['#2563eb',item=>item.cpuPercent/Math.max(1,item.logicalCPUs)],['#16a34a',item=>100*item.systemMemoryUsed/item.systemMemory]]){ctx.strokeStyle=color;ctx.beginPath();samples.forEach((item,index)=>{const x=10+index*580/59,y=150-Math.min(100,Math.max(0,get(item)))*1.2;if(index)ctx.lineTo(x,y);else ctx.moveTo(x,y);});ctx.stroke();}}
el('monitor').onclick=()=>{if(monitorTimer)clearInterval(monitorTimer);const update=async()=>{try{const data=await api('/monitor');el('metrics').textContent=JSON.stringify(data,null,2);chart(data);}catch(error){message(error.message);clearInterval(monitorTimer);}};update();monitorTimer=setInterval(update,2000);};window.addEventListener('pagehide',()=>{if(monitorTimer)clearInterval(monitorTimer);});
</script></body></html>`;
}
