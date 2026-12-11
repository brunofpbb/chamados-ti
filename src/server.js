require('dotenv').config();
const express=require('express'),helmet=require('helmet'),cookie=require('cookie-parser'),rateLimit=require('express-rate-limit'),multer=require('multer'),crypto=require('crypto'),bcrypt=require('bcryptjs'),{Pool}=require('pg'),fs=require('fs'),path=require('path');
const alter=require('./alterdata'),{send,esc}=require('./mail');
const {validateEmail}=require('./email-validation');
const app=express();app.disable('x-powered-by');app.set('trust proxy',1);app.use(helmet({contentSecurityPolicy:{directives:{defaultSrc:["'self'"],scriptSrc:["'self'"],styleSrc:["'self'"],imgSrc:["'self'","data:"],connectSrc:["'self'"]}}}));app.use(express.json({limit:'70kb'}));app.use(cookie());
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_SSL==='true'?{rejectUnauthorized:true}:undefined});
const safe=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const publicUrl=process.env.PUBLIC_URL||'https://chamados.up.railway.app';
const secret=process.env.SESSION_SECRET;
// A chave precisa ser configurada como variável secreta no Railway, nunca no repositório.
if(!secret||secret.length<32)throw Error('Configuração ausente: SESSION_SECRET deve conter pelo menos 32 caracteres. Defina em Railway > Serviço > Variables.');
if(!process.env.DATABASE_URL)throw Error('Configuração ausente: DATABASE_URL. Adicione um PostgreSQL ao projeto e vincule a variável DATABASE_URL ao serviço chamados-ti.');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const cpfHash=cpf=>crypto.createHmac('sha256',secret).update(String(cpf||'').replace(/\D/g,'')).digest('hex');
const loginBase=name=>{const words=String(name||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().match(/[a-z0-9]+/g)||[];return [words[0],words.length>1?words[words.length-1]:''].filter(Boolean).join('.')||'colaborador';};
async function allocateLogin(db,name){const base=loginBase(name);for(let i=0;i<10000;i++){const login=i?base+'.'+(i+1):base;const r=await db.query('SELECT 1 FROM usuarios WHERE login=$1',[login]);if(!r.rowCount)return login;}throw Error('Não foi possível gerar um login único');}
async function checkEmployee(u){if(u.is_test){return u.test_expires_at&&new Date(u.test_expires_at).getTime()>Date.now()?{name:u.name,active:true}:null;}return alter.findActive(u.company_code,u.employee_id,u.employee_lookup||u.name,u.cpf_hash,cpfHash);}

const sign=s=>crypto.createHmac('sha256',secret).update(s).digest('base64url');
const session=u=>{const v=Buffer.from(JSON.stringify({id:u.id,exp:Date.now()+8*3600000})).toString('base64url');return v+'.'+sign(v);};
function setCookie(res,u){res.cookie('turin_ti',session(u),{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'lax',maxAge:8*3600000,path:'/'});}
// Origin check for state-changing operations and cookies; same-site POSTs are not enough alone.
app.use('/api',(req,res,next)=>{if(!['GET','HEAD','OPTIONS'].includes(req.method)){const origin=req.get('origin');if(origin&&origin!==new URL(publicUrl).origin)return res.status(403).json({erro:'Origem não permitida'});}next();});
async function auth(req,res,next){try{const raw=req.cookies.turin_ti||'',split=raw.split('.');if(split.length!==2||split[1].length!==sign(split[0]).length||!crypto.timingSafeEqual(Buffer.from(sign(split[0])),Buffer.from(split[1])))return res.status(401).json({erro:'Entre novamente'});const payload=JSON.parse(Buffer.from(split[0],'base64url').toString());if(Date.now()>payload.exp)return res.status(401).json({erro:'Sessão expirada'});const q=await pool.query('SELECT id,name,login,email,company_code,employee_id,employee_lookup,cpf_hash,role,enabled,is_test,test_expires_at FROM usuarios WHERE id=$1',[payload.id]);const u=q.rows[0];if(!u?.enabled)return res.status(401).json({erro:'Usuário inativo'});
 // TODOS os perfis vinculados ao Alterdata; impedir acesso mesmo com sessão existente.
 const current=await checkEmployee(u);
 if(!current)return res.status(403).json({erro:'Funcionário desligado ou não localizado no Alterdata'});
 req.user=u;next();}catch(e){next(e);}}
const manager=(req,res,next)=>['ANALISTA','ADMIN'].includes(req.user.role)?next():res.status(403).json({erro:'Acesso restrito à equipe de TI'});
const admin=(req,res,next)=>req.user.role==='ADMIN'?next():res.status(403).json({erro:'Apenas administrador'});
// Limites independentes: o primeiro acesso não pode bloquear logins posteriores.
// Apenas HTTP 401 (senha inválida) consome a cota de falha de login.
const loginThrottle=rateLimit({windowMs:15*60000,limit:10,standardHeaders:'draft-7',legacyHeaders:false,
 skipSuccessfulRequests:true,requestWasSuccessful:(_req,res)=>res.statusCode!==401,
 keyGenerator:req=>crypto.createHash('sha256').update(String(req.ip)+'|'+String(req.body?.login||'').trim().toLowerCase()).digest('hex'),
 message:{erro:'Muitas senhas incorretas para este login. Aguarde alguns minutos ou recupere sua senha.'}});
const loginIpThrottle=rateLimit({windowMs:15*60000,limit:60,standardHeaders:'draft-7',legacyHeaders:false,
 skipSuccessfulRequests:true,requestWasSuccessful:(_req,res)=>res.statusCode!==401,
 message:{erro:'Muitas tentativas de senha inválida nesta rede. Aguarde alguns minutos.'}});
const identifyThrottle=rateLimit({windowMs:15*60000,limit:60,standardHeaders:'draft-7',legacyHeaders:false,
 message:{erro:'Muitas consultas ao CPF. Aguarde alguns minutos antes de continuar.'}});
const registrationThrottle=rateLimit({windowMs:15*60000,limit:12,standardHeaders:'draft-7',legacyHeaders:false,
 message:{erro:'Muitos cadastros nesta rede. Aguarde alguns minutos antes de continuar.'}});
const resetThrottle=rateLimit({windowMs:15*60000,limit:12,standardHeaders:'draft-7',legacyHeaders:false,
 message:{erro:'Muitas solicitações de recuperação. Aguarde alguns minutos.'}});
const passwordThrottle=rateLimit({windowMs:15*60000,limit:12,standardHeaders:'draft-7',legacyHeaders:false,
 message:{erro:'Muitas tentativas de definição de senha. Aguarde alguns minutos.'}});
// A consulta de empresas/funcionários dispara várias pesquisas durante a digitação.
// Não deve consumir a mesma cota de convites ou tentativas de autenticação.
const lookupThrottle=rateLimit({windowMs:15*60000,limit:120,standardHeaders:'draft-7',legacyHeaders:false,
 message:{erro:'Muitas consultas ao cadastro. Aguarde alguns minutos e tente novamente.'}});
const inviteThrottle=rateLimit({windowMs:15*60000,limit:12,standardHeaders:'draft-7',legacyHeaders:false,
 keyGenerator:req=>'admin:'+String(req.user.id),
 message:{erro:'Limite de 12 convites por administrador em 15 minutos. Aguarde e tente novamente.'}});
app.get('/api/health',safe(async(req,res)=>{await pool.query('SELECT 1');res.json({ok:true});}));
app.get('/api/public/companies',lookupThrottle,safe(async(req,res)=>res.json(await alter.activeCompanies())));
// Catálogo completo somente para usuários autenticados, para preservar nomes históricos.
app.get('/api/companies/catalog',auth,safe(async(req,res)=>res.json(await alter.companies())));
app.get('/api/public/identify',identifyThrottle,safe(async(req,res)=>{
 const company=String(req.query.company||'').trim(),cpf=String(req.query.cpf||'').replace(/\D/g,'');
 if(!/^\d{11}$/.test(cpf))return res.status(400).json({erro:'CPF inválido'});
 const companies=await alter.companies();
 if(!companies.some(c=>c.code===company))return res.status(400).json({erro:'Empresa inválida'});
 const employee=await alter.findActiveByCpf(company,cpf);
 if(!employee)return res.status(404).json({erro:'Nenhum vínculo ativo localizado'});
 return res.json({name:employee.name,active:true});
}));
app.get('/api/public/employees',lookupThrottle,safe(async(req,res)=>{const company=String(req.query.company||''),term=String(req.query.term||'').trim();if(!company||term.length<3)return res.json([]);const companies=await alter.companies();if(!companies.some(c=>c.code===company))return res.status(400).json({erro:'Empresa inválida'});const list=await alter.employees(company,term);res.json(list.map(alter.normalize).filter(e=>e.active&&e.name.toLocaleLowerCase('pt-BR').includes(term.toLocaleLowerCase('pt-BR'))).slice(0,20).map(e=>({id:e.id,name:e.name})));}));
async function tokenFor(user,purpose){const raw=crypto.randomBytes(32).toString('base64url');await pool.query('INSERT INTO tokens_acesso(user_id,token_hash,purpose,expires_at) VALUES($1,$2,$3,now()+interval \'30 minutes\')',[user.id,sha(raw),purpose]);return raw;}
const link=(token)=>new URL('/?token='+encodeURIComponent(token),publicUrl).toString();
app.post('/api/public/register',registrationThrottle,safe(async(req,res)=>{
 const company=String(req.body?.company||'').trim(),cpf=String(req.body?.cpf||'').replace(/\D/g,''),email=String(req.body?.email||'').trim().toLowerCase();
 if(!/^\d{11}$/.test(cpf))return res.status(400).json({erro:'Informe um CPF com 11 dígitos'});
 if(email!==String(req.body?.emailConfirmation||'').trim().toLowerCase())return res.status(400).json({erro:'Os dois endereços de e-mail precisam ser iguais.'});
 await validateEmail(email);
 const companies=await alter.companies();if(!companies.some(x=>x.code===company))return res.status(400).json({erro:'Empresa inválida'});
 const employee=await alter.findActiveByCpf(company,cpf);
 if(!employee)return res.status(400).json({erro:'Não foi localizado vínculo ativo para o CPF e empresa informados'});
 const existing=await pool.query('SELECT 1 FROM usuarios WHERE company_code=$1 AND (employee_id=$2 OR cpf_hash=$3)',[company,employee.id,cpfHash(cpf)]);
 if(existing.rowCount)return res.status(409).json({erro:'Funcionário já cadastrado. Use o login existente ou recupere sua senha.'});
 let user;
 const client=await pool.connect();
 try{await client.query('BEGIN');
   const login=await allocateLogin(client,employee.name);
   const q=await client.query("INSERT INTO usuarios(company_code,employee_id,employee_lookup,cpf_hash,login,name,email,role) VALUES($1,$2,$3,$4,$5,$6,$7,'COLABORADOR') RETURNING id,email,login",[company,employee.id,employee.lookup||employee.name,cpfHash(cpf),login,employee.name,email]);user=q.rows[0];await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({erro:'Funcionário ou login já cadastrado. Atualize a página e tente novamente.'});throw e;}finally{client.release();}
 const code=await tokenFor(user,'ATIVACAO');
 try{await send(email,'Ativação de acesso | Chamados TI Turin',`<p>Olá, ${esc(employee.name)}!</p><p>Seu login: <strong>${esc(user.login)}</strong></p><p>Confirme o endereço informado e crie sua senha pelo link (válido por 30 minutos):</p><p><a href="${esc(link(code))}">Validar e-mail e criar senha</a></p><p>Se não solicitou o cadastro, ignore esta mensagem e avise a TI.</p>`);}
 catch(e){console.error('Falha ao enviar ativação',e);return res.status(503).json({erro:'Cadastro registrado, mas envio do e-mail falhou. Solicite recuperação por login e e-mail.'});}
 res.json({ok:true,login:user.login,mensagem:'Confira seu e-mail para confirmar o endereço e criar a senha. Seu login é '+user.login+'.'});
}));
app.post('/api/public/reset',resetThrottle,safe(async(req,res)=>{
 const login=String(req.body?.login||'').trim().toLowerCase(),email=String(req.body?.email||'').trim().toLowerCase();
 if(login&&email){const q=await pool.query('SELECT * FROM usuarios WHERE login=$1 AND lower(email)=$2 AND enabled=true',[login,email]);
  if(q.rowCount){const u=q.rows[0];if(await checkEmployee(u)){const token=await tokenFor(u,'RESET');await send(email,'Recuperar senha | Chamados TI Turin',`<p>Login: <strong>${esc(u.login)}</strong></p><p><a href="${esc(link(token))}">Criar nova senha (30 minutos)</a></p>`);}}}
 res.json({ok:true,mensagem:'Se o login e e-mail estiverem corretos e o vínculo ativo, enviaremos um link.'});
}));
app.post('/api/public/set-password',passwordThrottle,safe(async(req,res)=>{
 const raw=String(req.body?.token||''),password=String(req.body?.password||'');
 if(password.length<10||password.length>128)return res.status(400).json({erro:'Senha deve ter de 10 a 128 caracteres'});
 const q=await pool.query('SELECT t.*,u.company_code,u.employee_id,u.employee_lookup,u.name,u.cpf_hash,u.enabled,u.login,u.is_test,u.test_expires_at FROM tokens_acesso t JOIN usuarios u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.used_at IS NULL AND t.expires_at>now()',[sha(raw)]);
 const t=q.rows[0];if(!t?.enabled)return res.status(400).json({erro:'Link inválido ou expirado'});
 if(!await checkEmployee(t))return res.status(403).json({erro:'Funcionário desligado ou vínculo indisponível'});
 const client=await pool.connect();try{await client.query('BEGIN');
 const updated=await client.query('UPDATE tokens_acesso SET used_at=now() WHERE id=$1 AND used_at IS NULL RETURNING id',[t.id]);
 if(!updated.rowCount)throw Object.assign(Error('Link já utilizado'),{status:409});
 await client.query('UPDATE usuarios SET passhash=$1 WHERE id=$2',[await bcrypt.hash(password,12),t.user_id]);
 await client.query('UPDATE tokens_acesso SET used_at=now() WHERE user_id=$1 AND used_at IS NULL',[t.user_id]);
 await client.query('COMMIT');}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
 setCookie(res,{id:t.user_id});res.json({ok:true,login:t.login,authenticated:true});
}));
app.post('/api/public/login',loginIpThrottle,loginThrottle,safe(async(req,res)=>{
 const login=String(req.body?.login||'').trim().toLowerCase(),password=String(req.body?.password||'');
 const q=await pool.query('SELECT * FROM usuarios WHERE login=$1 AND enabled=true',[login]);
 const u=q.rows[0];if(!u?.passhash||!await bcrypt.compare(password,u.passhash))return res.status(401).json({erro:'Login ou senha incorretos'});
 if(!await checkEmployee(u))return res.status(403).json({erro:'Funcionário desligado ou vínculo funcional indisponível'});
 setCookie(res,u);res.json({id:u.id,name:u.name,login:u.login,role:u.role});
}));
app.post('/api/logout',(_req,res)=>{res.clearCookie('turin_ti',{path:'/'});res.json({ok:true});});
app.get('/api/me',auth,(req,res)=>{const {id,name,login,email,company_code,role,is_test,test_expires_at}=req.user;res.json({id,name,login,email,company_code,role,is_test,test_expires_at});});
const allowed=['image/jpeg','image/png','image/webp','application/pdf'];
const textAttachmentMimes={
 '.json':{accepted:['application/json','text/json','text/plain','application/octet-stream',''],stored:'application/json'},
 '.xml':{accepted:['application/xml','text/xml','text/plain','application/octet-stream',''],stored:'application/xml'}
};
function attachmentType(file){
 const ext=path.extname(String(file.originalname||'')).toLowerCase();
 const rule=textAttachmentMimes[ext];
 if(rule)return rule.accepted.includes(String(file.mimetype||'').toLowerCase())?rule.stored:null;
 return allowed.includes(file.mimetype)?file.mimetype:null;
}
const upload=multer({
 storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024,files:5},
 fileFilter:(req,file,cb)=>{
  if(!attachmentType(file))return cb(Object.assign(new Error('Formato não permitido: '+file.originalname+'. Utilize JPG, PNG, WEBP, PDF, JSON ou XML.'),{status:400}));
  cb(null,true);
 }
});
function validateAttachment(file,mime){
 const magic=file.buffer;
 if(mime==='application/json'||mime==='application/xml'){
  let content;
  try{content=new TextDecoder('utf-8',{fatal:true}).decode(magic).replace(/^\uFEFF/,'').trim();}
  catch{return false;}
  if(!content||content.includes('\u0000'))return false;
  if(mime==='application/json'){
   try{JSON.parse(content);return true;}catch{return false;}
  }
  // Não processamos XML no servidor; bloqueamos DTD/entidades externas e
  // verificamos que possui estrutura inicial de documento XML.
  return /^<(?:(?:\?xml\s[^>]*\?>)\s*)?[A-Za-z_][\w:.-]*(?:\s|\/?>)/i.test(content)
   && !/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(content);
 }
 return mime==='application/pdf'?magic.subarray(0,5).toString()==='%PDF-':
  mime==='image/png'?magic.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')):
  mime==='image/jpeg'?magic.subarray(0,3).equals(Buffer.from('ffd8ff','hex')):
  magic.subarray(0,4).toString()==='RIFF'&&magic.subarray(8,12).toString()==='WEBP';
}
async function saveAttachments(client,files,ticket,user,interaction=null){
 for(const f of files||[]){
  const mime=attachmentType(f);
  if(!mime||!validateAttachment(f,mime))throw Object.assign(new Error('Arquivo inválido ou corrompido: '+f.originalname),{status:400});
  await client.query('INSERT INTO anexos(ticket_id,interaction_id,filename,mime,data,uploaded_by) VALUES($1,$2,$3,$4,$5,$6)',
   [ticket,interaction,path.basename(f.originalname).slice(0,180),mime,f.buffer,user]);
 }
}
const listSql='SELECT t.id,t.subject,t.category,t.description,t.urgency,t.status,t.company_code,t.assignee_id,t.requester_id,t.created_at,t.updated_at,t.resolved_at,t.resolution_summary,u.name AS requester_name,a.name AS assignee_name FROM chamados t JOIN usuarios u ON u.id=t.requester_id LEFT JOIN usuarios a ON a.id=t.assignee_id';
app.get('/api/tickets',auth,safe(async(req,res)=>{
 const analyst=req.user.role!=='COLABORADOR';
 const sharedSql=listSql.replace(
  ' FROM chamados t JOIN usuarios u',
  ', EXISTS (SELECT 1 FROM chamados_compartilhados c WHERE c.ticket_id=t.id AND c.user_id=$1) AS shared_with_me FROM chamados t JOIN usuarios u'
 );
 const sql=sharedSql+(analyst?'':' WHERE t.requester_id=$2')+' ORDER BY t.created_at DESC LIMIT 500';
 const q=await pool.query(sql,analyst?[req.user.id]:[req.user.id,req.user.id]);
 res.json(q.rows);
}));
// Aviso inicial à equipe: um envio por endereço, independentemente de quantas contas
// ativas compartilhem o mesmo e-mail. Perfis de teste não usam correspondência eletrônica.
async function notifyStaffTicketOpened(ticket,requester){
 const result=await pool.query(
  "SELECT DISTINCT lower(trim(email)) AS email FROM usuarios WHERE enabled=true AND is_test=false AND role IN ('ANALISTA','ADMIN') AND nullif(trim(email),'') IS NOT NULL AND lower(trim(email))<>lower($1) ORDER BY 1",
  [requester.is_test?'':requester.email||'']
 );
 if(!result.rowCount)return;
 let companyName='Empresa não identificada';
 try{
  const companies=await alter.companies();
  companyName=companies.find(c=>String(c.code)===String(requester.company_code))?.name||companyName;
 }catch(e){console.warn('Não foi possível consultar nome da empresa para e-mail de abertura:',e.message);}
 const subject='Novo chamado #'+String(ticket.id).padStart(5,'0')+' | Chamados TI Turin';
 const priorities={BAIXA:'Baixa',NORMAL:'Normal',ALTA:'Alta',CRITICA:'Crítica'};
 const html=`<p>Um novo chamado de TI foi registrado e está aguardando atendimento.</p>
 <p><b>Chamado:</b> #${String(ticket.id).padStart(5,'0')}</p>
 <p><b>Solicitante:</b> ${esc(requester.name)}</p>
 <p><b>Empresa:</b> ${esc(companyName)}</p>
 <p><b>Assunto:</b> ${esc(ticket.subject)}</p>
 <p><b>Categoria:</b> ${esc(ticket.category)}</p>
 <p><b>Prioridade:</b> ${esc(priorities[ticket.urgency]||ticket.urgency)}</p>
 <p><b>Situação:</b> Aberto — aguardando atendimento.</p>
 <p><a href="${esc(publicUrl)}">Acessar a central de chamados</a></p>`;
 const outcomes=await Promise.allSettled(result.rows.map(row=>send(row.email,subject,html)));
 for(let i=0;i<outcomes.length;i++){
  if(outcomes[i].status==='rejected')console.error('Falha na notificação de novo chamado para a equipe de TI:',outcomes[i].reason?.message||outcomes[i].reason);
 }
}
app.post('/api/tickets',auth,upload.array('files',5),safe(async(req,res)=>{const {subject,description,category,urgency}=req.body;if(!subject?.trim()||subject.length>180||!description?.trim()||description.length>5000)return res.status(400).json({erro:'Informe assunto e descrição'});const urg=['BAIXA','NORMAL','ALTA','CRITICA'].includes(urgency)?urgency:'NORMAL';const client=await pool.connect();let row;try{await client.query('BEGIN');const r=await client.query('INSERT INTO chamados(requester_id,company_code,subject,description,category,urgency) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,subject,category,urgency',[req.user.id,req.user.company_code,subject.trim(),description.trim(),String(category||'Outros').slice(0,80),urg]);row=r.rows[0];await client.query("INSERT INTO interacoes(ticket_id,author_id,kind,body) VALUES($1,$2,'ABERTURA',$3)",[row.id,req.user.id,description.trim()]);await saveAttachments(client,req.files,row.id,req.user.id);await client.query('COMMIT');}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}if(!req.user.is_test)send(req.user.email,'Chamado #'+row.id+' aberto | Turin',`<p>Seu chamado <strong>#${row.id}</strong> foi registrado com sucesso. A equipe de TI já pode acompanhar sua solicitação.</p><p><b>Assunto:</b> ${esc(subject)}</p><p><b>Categoria:</b> ${esc(String(category||'Outros'))}</p><p><b>Prioridade:</b> ${esc(urg)}</p><p><b>Situação:</b> Aberto, aguardando atendimento.</p>`).catch(e=>console.error('Notificação',e));notifyStaffTicketOpened(row,req.user).catch(e=>console.error('Erro ao notificar equipe sobre novo chamado:',e.message));res.status(201).json({id:row.id});}));
async function ticketAccess(req,res,next){try{const q=await pool.query(listSql+' WHERE t.id=$1',[req.params.id]);const t=q.rows[0];if(!t)return res.status(404).json({erro:'Chamado não encontrado'});if(req.user.role==='COLABORADOR'&&String(t.requester_id)!==String(req.user.id))return res.status(403).json({erro:'Sem acesso'});req.ticket=t;next();}catch(e){next(e);}}
app.get('/api/tickets/:id',auth,ticketAccess,safe(async(req,res)=>{const isStaff=req.user.role!=='COLABORADOR';
 const i=await pool.query("SELECT i.id,i.author_id,i.kind,i.body,i.visibility,i.created_at,u.name AS author FROM interacoes i JOIN usuarios u ON u.id=i.author_id WHERE i.ticket_id=$1 AND ($2::boolean OR i.visibility='SOLICITANTE') ORDER BY i.created_at,i.id",[req.params.id,isStaff]);
 // Compatibilidade com registros de atribuição antigos que armazenaram IDs no texto.
 // Corrige somente a apresentação; o histórico original permanece preservado no banco.
 const legacyIds=new Set();
 const responsibilityPattern=/responsável:\s*(não atribuído|\d+)\s*→\s*(não atribuído|\d+)/gi;
 for(const interaction of i.rows){
  if(interaction.kind!=='ALTERACAO')continue;
  for(const match of String(interaction.body).matchAll(responsibilityPattern)){
   for(const value of [match[1],match[2]])if(/^\d+$/.test(value))legacyIds.add(value);
  }
 }
 if(legacyIds.size){
  const users=await pool.query('SELECT id,name FROM usuarios WHERE id=ANY($1::bigint[])',[Array.from(legacyIds)]);
  const lookup=new Map(users.rows.map(row=>[String(row.id),row.name]));
  for(const interaction of i.rows){
   if(interaction.kind!=='ALTERACAO')continue;
   interaction.body=String(interaction.body).replace(responsibilityPattern,(text,from,to)=>{
    const display=value=>/^\d+$/.test(value)?lookup.get(value)||'Usuário indisponível':value;
    return 'responsável: '+display(from)+' → '+display(to);
   });
  }
 }

 const a=await pool.query("SELECT a.id,a.interaction_id,a.filename,a.mime,a.created_at FROM anexos a LEFT JOIN interacoes i ON i.id=a.interaction_id WHERE a.ticket_id=$1 AND ($2::boolean OR a.interaction_id IS NULL OR i.visibility='SOLICITANTE') ORDER BY a.id",[req.params.id,isStaff]);const shared=await pool.query('SELECT u.id,u.name,u.role,c.created_at FROM chamados_compartilhados c JOIN usuarios u ON u.id=c.user_id WHERE c.ticket_id=$1 ORDER BY u.name',[req.params.id]);const review=await pool.query('SELECT rating,solution_rating,time_rating,comment,created_at FROM avaliacoes_chamados WHERE ticket_id=$1',[req.params.id]);
 res.json({ticket:{...req.ticket,shared_with_me:shared.rows.some(u=>String(u.id)===String(req.user.id))},interactions:i.rows,attachments:a.rows,shared:isStaff?shared.rows:[],review:review.rows[0]||null});}));
app.post('/api/tickets/:id/share',auth,manager,ticketAccess,safe(async(req,res)=>{
 const ticket=req.ticket;
 if(['CANCELADO','RESOLVIDO'].includes(ticket.status))return res.status(409).json({erro:'Chamado encerrado'});
 if(req.user.role!=='ADMIN'&&String(ticket.assignee_id)!==String(req.user.id))return res.status(403).json({erro:'Somente o responsável atual ou um administrador pode compartilhar'});
 const userId=Number(req.body?.userId);
 if(!Number.isSafeInteger(userId)||userId<1||String(userId)===String(ticket.assignee_id))return res.status(400).json({erro:'Selecione outro analista ou administrador'});
 const q=await pool.query("SELECT id,name,email FROM usuarios WHERE id=$1 AND enabled=true AND role IN ('ANALISTA','ADMIN') AND (is_test=false OR test_expires_at>now())",[userId]);
 const invited=q.rows[0];if(!invited)return res.status(400).json({erro:'Analista ou administrador indisponível'});
 const client=await pool.connect();let created=false;
 try{await client.query('BEGIN');
 const change=await client.query('INSERT INTO chamados_compartilhados(ticket_id,user_id,added_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING user_id',[ticket.id,userId,req.user.id]);created=change.rowCount>0;
 if(created){await client.query("INSERT INTO interacoes(ticket_id,author_id,kind,body) VALUES($1,$2,'COMPARTILHAMENTO',$3)",[ticket.id,req.user.id,'Chamado compartilhado com '+invited.name]);await client.query('UPDATE chamados SET updated_at=now() WHERE id=$1',[ticket.id]);}
 await client.query('COMMIT');}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
 if(created&&!invited.email.endsWith('@example.invalid')){send(invited.email,'Chamado #'+ticket.id+' compartilhado com você',`<p>O chamado <strong>#${ticket.id}</strong> foi compartilhado com você.</p><p><strong>Assunto:</strong> ${esc(ticket.subject)}</p><p>Você pode acompanhar e interagir no portal. O responsável principal permanece o mesmo.</p>`).catch(console.error);}
 res.json({ok:true,created});
}));
app.delete('/api/tickets/:id/share/:userId',auth,manager,ticketAccess,safe(async(req,res)=>{
 if(req.user.role!=='ADMIN'&&String(req.ticket.assignee_id)!==String(req.user.id))return res.status(403).json({erro:'Apenas responsável principal ou administrador'});
 const r=await pool.query('DELETE FROM chamados_compartilhados WHERE ticket_id=$1 AND user_id=$2 RETURNING user_id',[req.ticket.id,req.params.userId]);
 if(r.rowCount){await pool.query("INSERT INTO interacoes(ticket_id,author_id,kind,body) VALUES($1,$2,'COMPARTILHAMENTO',$3)",[req.ticket.id,req.user.id,'Acesso compartilhado removido do usuário #'+req.params.userId]);}
 res.json({ok:true,removed:r.rowCount>0});
}));
app.get('/api/attachments/:id',auth,safe(async(req,res)=>{const q=await pool.query("SELECT a.*,t.requester_id,i.visibility FROM anexos a JOIN chamados t ON t.id=a.ticket_id LEFT JOIN interacoes i ON i.id=a.interaction_id WHERE a.id=$1",[req.params.id]);const f=q.rows[0];if(!f)return res.sendStatus(404);if(req.user.role==='COLABORADOR'&&String(f.requester_id)!==String(req.user.id))return res.sendStatus(403);if(req.user.role==='COLABORADOR'&&f.visibility==='EQUIPE')return res.sendStatus(403);res.set({'Content-Type':f.mime,'Content-Disposition':'attachment; filename="'+f.filename.replace(/["\r\n]/g,'_')+'"','X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store'});res.send(f.data);}));
async function notifyTicketParticipants(ticketId,requesterId,subject,html){
 const q=await pool.query(`SELECT DISTINCT u.email FROM usuarios u WHERE u.enabled=true AND u.is_test=false AND u.id IN (
 SELECT $2::bigint UNION SELECT assignee_id FROM chamados WHERE id=$1 AND assignee_id IS NOT NULL
 UNION SELECT user_id FROM chamados_compartilhados WHERE ticket_id=$1
 )`,[ticketId,requesterId]);
 await Promise.allSettled(q.rows.map(u=>send(u.email,subject,html)));
}
const statuses=['ABERTO','EM_ATENDIMENTO','AGUARDANDO_USUARIO','RESOLVIDO','CANCELADO'];
const statusTitle=s=>({ABERTO:'Aberto',EM_ATENDIMENTO:'Em atendimento',AGUARDANDO_USUARIO:'Aguardando usuário',RESOLVIDO:'Resolvido',CANCELADO:'Cancelado'}[s]||s);

app.post('/api/tickets/:id/interaction',auth,ticketAccess,upload.array('files',5),safe(async(req,res)=>{
 const body=String(req.body?.body||'').trim(),visibility=String(req.body?.visibility||'SOLICITANTE');
 const isStaff=req.user.role!=='COLABORADOR';
 const awaitingReply=req.body?.awaitingReply==='true'||req.body?.awaitingReply===true;
 if(!body||body.length>5000)return res.status(400).json({erro:'Escreva uma mensagem'});
 if(!['SOLICITANTE','EQUIPE'].includes(visibility))return res.status(400).json({erro:'Destino da mensagem inválido'});
 if(visibility==='EQUIPE'&&!isStaff)return res.status(403).json({erro:'Mensagens internas são exclusivas da equipe de TI'});
 if(awaitingReply&&(!isStaff||visibility!=='SOLICITANTE'))return res.status(400).json({erro:'Aguardar resposta exige mensagem pública da equipe de TI'});
 const client=await pool.connect();
 let oldStatus,nextStatus,reason;
 try{
  await client.query('BEGIN');
  const lock=await client.query('SELECT status,requester_id,assignee_id FROM chamados WHERE id=$1 FOR UPDATE',[req.ticket.id]);
  if(!lock.rowCount)throw Object.assign(new Error('Chamado não encontrado'),{status:404});
  const t=lock.rows[0];oldStatus=t.status;nextStatus=oldStatus;
  // O primeiro analista/administrador que escreve assume o chamado não atribuído.
  // O bloqueio da linha garante que dois membros não se atribuam simultaneamente.
  const autoAssignee=isStaff&&t.assignee_id===null?req.user.id:null;
  if(['CANCELADO','RESOLVIDO'].includes(oldStatus))throw Object.assign(new Error('Chamado encerrado'),{status:409});
  if(!isStaff&&String(t.requester_id)!==String(req.user.id))throw Object.assign(new Error('Sem acesso'),{status:403});
  if(visibility==='SOLICITANTE'){
   if(isStaff){
    if(awaitingReply && oldStatus!=='AGUARDANDO_USUARIO'){
     nextStatus='AGUARDANDO_USUARIO';reason='Aguardando resposta do solicitante após mensagem da equipe de TI';
    }else if(!awaitingReply && ['ABERTO','AGUARDANDO_USUARIO'].includes(oldStatus)){
     nextStatus='EM_ATENDIMENTO';reason='Equipe de TI assumiu ou retomou o atendimento sem solicitar resposta';
    }
   }else if(oldStatus==='AGUARDANDO_USUARIO'){
    nextStatus=t.assignee_id?'EM_ATENDIMENTO':'ABERTO';
    reason='Resposta recebida do solicitante';
   }
  }
  const q=await client.query("INSERT INTO interacoes(ticket_id,author_id,kind,body,visibility) VALUES($1,$2,'MENSAGEM',$3,$4) RETURNING id",[req.ticket.id,req.user.id,body,visibility]);
  await saveAttachments(client,req.files,req.ticket.id,req.user.id,q.rows[0].id);
  if(nextStatus!==oldStatus||autoAssignee!==null){
   await client.query("UPDATE chamados SET status=$1,assignee_id=COALESCE(assignee_id,$3),updated_at=now(),waiting_since=CASE WHEN $1='AGUARDANDO_USUARIO' AND $4<>'AGUARDANDO_USUARIO' THEN now() WHEN $1<>'AGUARDANDO_USUARIO' THEN NULL ELSE waiting_since END,waiting_cycle=CASE WHEN $1='AGUARDANDO_USUARIO' AND $4<>'AGUARDANDO_USUARIO' THEN waiting_cycle+1 ELSE waiting_cycle END WHERE id=$2",[nextStatus,req.ticket.id,autoAssignee,oldStatus]);
   if(autoAssignee!==null){
    await client.query("INSERT INTO interacoes(ticket_id,author_id,kind,body,visibility) VALUES($1,$2,'ALTERACAO',$3,$4)",
     [req.ticket.id,req.user.id,'Responsável principal definido automaticamente na primeira mensagem: '+req.user.name+'.',visibility]);
   }
   if(nextStatus!==oldStatus){
    await client.query("INSERT INTO interacoes(ticket_id,author_id,kind,body,visibility) VALUES($1,$2,'ALTERACAO',$3,'SOLICITANTE')",
     [req.ticket.id,req.user.id,'Alteração automática: '+statusTitle(oldStatus)+' → '+statusTitle(nextStatus)+'. Motivo: '+reason+'.']);
   }
  }else await client.query('UPDATE chamados SET updated_at=now() WHERE id=$1',[req.ticket.id]);
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK');if(e.status)return res.status(e.status).json({erro:e.message});throw e;}finally{client.release();}
 if(visibility==='SOLICITANTE'){
  notifyTicketParticipants(req.ticket.id,req.ticket.requester_id,'Nova interação no chamado #'+req.ticket.id,`<p>Uma nova mensagem foi registrada no chamado <strong>#${esc(req.ticket.id)}</strong>.</p><blockquote>${esc(body)}</blockquote>${nextStatus!==oldStatus?'<p><strong>Nova situação:</strong> '+esc(statusTitle(nextStatus))+'</p>':''}<p>Acompanhe o histórico pelo portal.</p>`).catch(console.error);
 }
 // Nota interna: nunca notificar o solicitante nem alterar status.
 res.json({ok:true,visibility,status:nextStatus,statusChanged:nextStatus!==oldStatus});
}));
app.patch('/api/tickets/:id',auth,ticketAccess,safe(async(req,res)=>{
 const isManager=req.user.role!=='COLABORADOR',t=req.ticket;
 const requestedStatus=String(req.body?.status||t.status);
 const resolutionSummary=String(req.body?.resolutionSummary??t.resolution_summary??'').trim();
 if(resolutionSummary.length>2000)return res.status(400).json({erro:'Solução deve ter até 2.000 caracteres'});
 if(requestedStatus==='RESOLVIDO'&&!resolutionSummary)return res.status(400).json({erro:'Descreva a solução aplicada antes de resolver o chamado.'});
 if(!statuses.includes(requestedStatus))return res.status(400).json({erro:'Status inválido'});
 // O PostgreSQL retorna BIGINT como string (por exemplo, "15").
 // Validamos números enviados em novas atribuições, mas não rejeitamos IDs
 // existentes somente porque chegaram como texto do banco.
 const assigneeProvided=Object.prototype.hasOwnProperty.call(req.body||{},'assigneeId');
 const assignee=assigneeProvided?(req.body.assigneeId===null?null:Number(req.body.assigneeId)):t.assignee_id;
 if(assigneeProvided&&assignee!==null&&(!Number.isSafeInteger(assignee)||assignee<1))
  return res.status(400).json({erro:'ID do responsável inválido'});
 if(!isManager&&(requestedStatus!=='CANCELADO'||!['ABERTO','EM_ATENDIMENTO','AGUARDANDO_USUARIO'].includes(t.status)))return res.status(403).json({erro:'Só é permitido cancelar chamado em andamento'});
 // A elegibilidade do responsável é validada somente se houver nova atribuição.
 // Chamados já atribuídos continuam podendo ser resolvidos mesmo que o usuário
 // original tenha sido desativado, mudado de perfil ou expirado como conta de teste.
 const client=await pool.connect();let nextStatus,oldStatus,changed=false;
 try{
  await client.query('BEGIN');
  const locked=await client.query('SELECT status,assignee_id,requester_id FROM chamados WHERE id=$1 FOR UPDATE',[t.id]);
  if(!locked.rowCount)throw Object.assign(new Error('Chamado não encontrado'),{status:404});
  const current=locked.rows[0];oldStatus=current.status;
  if(['CANCELADO','RESOLVIDO'].includes(oldStatus))throw Object.assign(new Error('Chamado encerrado'),{status:409});
  if(!isManager&&String(current.requester_id)!==String(req.user.id))throw Object.assign(new Error('Sem acesso'),{status:403});
  // Analistas podem assumir um chamado sem responsável, mas nunca atribuir
  // a terceiros, remover ou trocar um responsável já designado.
  // A checagem acontece sob FOR UPDATE para impedir corridas entre analistas.
  const requestedAssignee=assigneeProvided?assignee:current.assignee_id;
  if(req.user.role==='ANALISTA' && String(requestedAssignee??'')!==String(current.assignee_id??'')){
   if(current.assignee_id!==null || String(requestedAssignee)!==String(req.user.id)){
    throw Object.assign(new Error('Apenas administradores podem atribuir ou trocar o responsável de outro analista. Você só pode assumir chamados sem responsável.'),{status:403});
   }
  }
  // O primeiro membro da TI que efetivamente altera a situação assume o chamado,
  // desde que ninguém tenha sido designado. Nunca sobrescrever um responsável.
  const firstStaffAction=isManager&&current.assignee_id===null&&
   requestedAssignee===null&&requestedStatus!==oldStatus&&requestedStatus!=='CANCELADO';
  const actualAssignee=firstStaffAction?req.user.id:(isManager?requestedAssignee:current.assignee_id);
  if(isManager&&actualAssignee!==null&&String(actualAssignee)!==String(current.assignee_id??'')){
   const eligible=await client.query("SELECT id FROM usuarios WHERE id=$1 AND role IN ('ANALISTA','ADMIN') AND enabled=true AND (is_test=false OR test_expires_at>now())",[actualAssignee]);
   if(!eligible.rowCount)throw Object.assign(new Error('O responsável selecionado não está ativo ou não possui perfil de analista/administrador. Selecione outro usuário.'),{status:400});
  }
  if(requestedStatus==='RESOLVIDO'&&!resolutionSummary)throw Object.assign(new Error('Descreva a solução aplicada antes de resolver o chamado.'),{status:400});
  if(requestedStatus==='RESOLVIDO'&&actualAssignee===null)
   throw Object.assign(new Error('É necessário definir um responsável principal antes de resolver o chamado.'),{status:400});
  nextStatus=requestedStatus;
  // Atribuir um chamado aberto assume o atendimento, sem sobrescrever outro status escolhido.
  const automaticallyAssumed=isManager&&oldStatus==='ABERTO'&&requestedStatus==='ABERTO'&&actualAssignee!==null&&String(actualAssignee)!==String(current.assignee_id);
  if(automaticallyAssumed)nextStatus='EM_ATENDIMENTO';
  changed=nextStatus!==oldStatus||String(actualAssignee??'')!==String(current.assignee_id??'');
  if(changed){
   await client.query("UPDATE chamados SET status=$1,assignee_id=$2,updated_at=now(),resolved_at=CASE WHEN $1='RESOLVIDO' THEN now() ELSE NULL END,resolution_summary=CASE WHEN $1='RESOLVIDO' THEN $4 ELSE resolution_summary END,waiting_since=CASE WHEN $1='AGUARDANDO_USUARIO' AND $5<>'AGUARDANDO_USUARIO' THEN now() WHEN $1<>'AGUARDANDO_USUARIO' THEN NULL ELSE waiting_since END,waiting_cycle=CASE WHEN $1='AGUARDANDO_USUARIO' AND $5<>'AGUARDANDO_USUARIO' THEN waiting_cycle+1 ELSE waiting_cycle END WHERE id=$3",[nextStatus,actualAssignee,t.id,resolutionSummary||null,oldStatus]);
   const names=await client.query('SELECT id,name FROM usuarios WHERE id=$1 OR id=$2',[current.assignee_id,actualAssignee]);
   const nameById=new Map(names.rows.map(user=>[String(user.id),user.name]));
   const oldAssigneeName=current.assignee_id===null?'Não atribuído':nameById.get(String(current.assignee_id))||'Usuário indisponível';
   const newAssigneeName=actualAssignee===null?'Não atribuído':nameById.get(String(actualAssignee))||'Usuário indisponível';
   const statusText=statusTitle(oldStatus)+' → '+statusTitle(nextStatus);
   const changedAssignee=String(current.assignee_id??'')!==String(actualAssignee??'');
   const message=firstStaffAction?
    'Responsável principal assumido automaticamente por '+newAssigneeName+' na primeira alteração de situação. Situação: '+statusText+'.':
    automaticallyAssumed?
     'Alteração automática: '+statusText+'. Motivo: chamado atribuído a '+newAssigneeName+'.':
     'Alteração de atendimento: '+statusText+(changedAssignee?'; responsável: '+oldAssigneeName+' → '+newAssigneeName:'')+'.';
   await client.query("INSERT INTO interacoes(ticket_id,author_id,kind,body) VALUES($1,$2,'ALTERACAO',$3)",[t.id,req.user.id,message]);
  }
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK');if(e.status)return res.status(e.status).json({erro:e.message});throw e;}finally{client.release();}
 if(changed)notifyTicketParticipants(t.id,t.requester_id,'Atualização do chamado #'+t.id,`<p>O chamado <strong>#${t.id}</strong> recebeu uma atualização.</p><p><b>Assunto:</b> ${esc(t.subject)}</p><p><b>Nova situação:</b> ${esc(statusTitle(nextStatus))}</p>${nextStatus==='RESOLVIDO'&&resolutionSummary?'<p><b>Solução aplicada:</b> '+esc(resolutionSummary)+'</p>':''}<p>Você pode acompanhar todas as etapas do atendimento no portal.</p>`).catch(console.error);
 res.json({ok:true,status:nextStatus,statusChanged:nextStatus!==oldStatus});
}));
app.get('/api/notifications',auth,safe(async(req,res)=>{
 // Pendências seguem o solicitante do chamado, independentemente do perfil do usuário.
 const q=await pool.query("SELECT t.id,t.subject,t.resolved_at,t.resolution_summary,t.assignee_id,a.name AS assignee_name,round((extract(epoch FROM(t.resolved_at-t.created_at))/3600)::numeric,1) AS duration_hours FROM chamados t LEFT JOIN avaliacoes_chamados v ON v.ticket_id=t.id LEFT JOIN usuarios a ON a.id=t.assignee_id WHERE t.requester_id=$1 AND t.status='RESOLVIDO' AND v.ticket_id IS NULL ORDER BY t.resolved_at DESC LIMIT 30",[req.user.id]);
 res.json({pending:q.rowCount,items:q.rows});
}));
// Reabertura pelo solicitante: mesma solicitação, sem perder histórico/participantes.
app.post('/api/tickets/:id/reopen',auth,ticketAccess,safe(async(req,res)=>{
 const reason=String(req.body?.reason||'').trim();
 if(reason.length<10||reason.length>2000)return res.status(400).json({erro:'Explique o que não funcionou (10 a 2.000 caracteres)'});
 if(String(req.user.id)!==String(req.ticket.requester_id))return res.status(403).json({erro:'Somente quem abriu o chamado pode reabri-lo'});
 const client=await pool.connect();
 let nextStatus;
 try{
  await client.query('BEGIN');
  const current=await client.query('SELECT status,requester_id,assignee_id,resolved_at FROM chamados WHERE id=$1 FOR UPDATE',[req.ticket.id]);
  if(!current.rowCount)throw Object.assign(new Error('Chamado não encontrado'),{status:404});
  const ticket=current.rows[0];
  if(String(ticket.requester_id)!==String(req.user.id))throw Object.assign(new Error('Sem permissão para reabrir este chamado'),{status:403});
  if(ticket.status!=='RESOLVIDO')throw Object.assign(new Error('Somente chamados resolvidos podem ser reabertos'),{status:409});
  if(!ticket.resolved_at||Date.now()-new Date(ticket.resolved_at).getTime()>72*3600000)throw Object.assign(new Error('O prazo de reabertura de 72 horas após a resolução terminou. Abra um novo chamado.'),{status:409});
  nextStatus=ticket.assignee_id?'EM_ATENDIMENTO':'ABERTO';
  await client.query("UPDATE chamados SET status=$1,resolved_at=NULL,updated_at=now(),waiting_since=NULL WHERE id=$2",[nextStatus,req.ticket.id]);
  await client.query("INSERT INTO interacoes(ticket_id,author_id,kind,body,visibility) VALUES($1,$2,'ALTERACAO',$3,'SOLICITANTE')",
   [req.ticket.id,req.user.id,'Chamado reaberto pelo solicitante: Resolvido → '+statusTitle(nextStatus)+'. Motivo: '+reason]);
  await client.query('COMMIT');
 }catch(e){
  await client.query('ROLLBACK');
  if(e.status)return res.status(e.status).json({erro:e.message});
  throw e;
 }finally{client.release();}
 notifyTicketParticipants(req.ticket.id,req.ticket.requester_id,'Chamado #'+String(req.ticket.id).padStart(5,'0')+' reaberto',`<p>O solicitante <strong>${esc(req.ticket.requester_name)}</strong> reabriu o chamado <strong>#${String(req.ticket.id).padStart(5,'0')}</strong>.</p><p><strong>Assunto:</strong> ${esc(req.ticket.subject)}</p><p><strong>Motivo:</strong> ${esc(reason)}</p><p><strong>Nova situação:</strong> ${esc(statusTitle(nextStatus))}</p><p><a href="${esc(publicUrl)}">Acompanhar no portal</a></p>`).catch(console.error);
 res.json({ok:true,status:nextStatus});
}));
app.post('/api/tickets/:id/review',auth,ticketAccess,safe(async(req,res)=>{
 if(req.user.role!=='COLABORADOR'&&String(req.user.id)!==String(req.ticket.requester_id))return res.status(403).json({erro:'Somente o solicitante pode avaliar'});
 if(String(req.user.id)!==String(req.ticket.requester_id))return res.status(403).json({erro:'Somente o solicitante pode avaliar'});
 if(req.ticket.status!=='RESOLVIDO')return res.status(409).json({erro:'O chamado precisa estar resolvido para ser avaliado'});
 const rating=Number(req.body?.rating),solution=Number(req.body?.solutionRating),time=Number(req.body?.timeRating),comment=String(req.body?.comment||'').trim();
 if(![rating,solution,time].every(n=>Number.isInteger(n)&&n>=1&&n<=5)||comment.length>1000)return res.status(400).json({erro:'Avalie atendimento, solução e prazo com notas de 1 a 5'});
 const q=await pool.query('INSERT INTO avaliacoes_chamados(ticket_id,requester_id,rating,solution_rating,time_rating,comment) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(ticket_id) DO NOTHING RETURNING ticket_id',[req.ticket.id,req.user.id,rating,solution,time,comment]);
 if(!q.rowCount)return res.status(409).json({erro:'Este chamado já foi avaliado'});
 res.status(201).json({ok:true});
}));
app.get('/api/analysts',auth,manager,safe(async(req,res)=>{const q=await pool.query("SELECT id,name,company_code,email,role FROM usuarios WHERE role IN ('ANALISTA','ADMIN') AND enabled=true ORDER BY name");res.json(q.rows);}));
app.get('/api/dashboard',auth,manager,safe(async(req,res)=>{
 const options={'7':7,'30':30,'90':90,'365':365,'all':null};
 const period=String(req.query.period||'30');
 if(!Object.hasOwn(options,period))return res.status(400).json({erro:'Período inválido'});
 const days=options[period];
 const company=String(req.query.company||'').trim(),category=String(req.query.category||'').trim();
 const analystRaw=String(req.query.analyst||'').trim();
 if(company.length>80||category.length>120||analystRaw.length>20||(analystRaw&&!/^[1-9]\d*$/.test(analystRaw)))return res.status(400).json({erro:'Filtro inválido'});
 const analyst=analystRaw?Number(analystRaw):null;
 if(analyst!==null&&!Number.isSafeInteger(analyst))return res.status(400).json({erro:'Analista inválido'});
 const params=[days,company||null,analyst,category||null];
 const where="($1::int IS NULL OR t.created_at >= now() - ($1::int * interval '1 day')) AND ($2::text IS NULL OR t.company_code=$2) AND ($3::bigint IS NULL OR t.assignee_id=$3) AND ($4::text IS NULL OR t.category=$4)";
 const [overall,statuses,daily,units,categories,priorities,analysts,aging,filterOptions,reviews]=await Promise.all([
  pool.query(`SELECT count(*)::int total,count(*) FILTER(WHERE t.status='RESOLVIDO')::int resolved,
   count(*) FILTER(WHERE t.status='CANCELADO')::int cancelled,
   count(*) FILTER(WHERE t.status='ABERTO')::int open,
   count(*) FILTER(WHERE t.status='EM_ATENDIMENTO')::int in_progress,
   count(*) FILTER(WHERE t.status='AGUARDANDO_USUARIO')::int waiting,
   count(*) FILTER(WHERE t.assignee_id IS NULL AND t.status NOT IN ('CANCELADO','RESOLVIDO'))::int unassigned,
   round((avg(extract(epoch FROM(t.resolved_at-t.created_at))/3600) FILTER(WHERE t.resolved_at IS NOT NULL))::numeric,1) avg_resolution_hours
   FROM chamados t WHERE ${where}`,[...params]),
  pool.query(`SELECT status,count(*)::int total FROM chamados t WHERE ${where} GROUP BY status ORDER BY total DESC`,[...params]),
  pool.query(`SELECT to_char(t.created_at AT TIME ZONE 'America/Sao_Paulo','YYYY-MM-DD') AS day,
   count(*)::int total,count(*) FILTER(WHERE t.status='RESOLVIDO')::int resolved
   FROM chamados t WHERE ${where} GROUP BY 1 ORDER BY 1`,[...params]),
  pool.query(`SELECT t.company_code,count(*)::int total,count(*) FILTER(WHERE t.status='RESOLVIDO')::int resolved
   FROM chamados t WHERE ${where} GROUP BY t.company_code ORDER BY total DESC`,[...params]),
  pool.query(`SELECT t.category,count(*)::int total FROM chamados t WHERE ${where} GROUP BY t.category ORDER BY total DESC`,[...params]),
  pool.query(`SELECT t.urgency,count(*)::int total FROM chamados t WHERE ${where} GROUP BY t.urgency ORDER BY total DESC`,[...params]),
  pool.query(`SELECT u.id,u.name,u.company_code,u.role,
   count(t.id)::int total_assigned,
   count(t.id) FILTER (WHERE t.status='RESOLVIDO')::int resolved,
   count(t.id) FILTER (WHERE t.status IN ('ABERTO','EM_ATENDIMENTO','AGUARDANDO_USUARIO'))::int active,
   count(t.id) FILTER (WHERE t.status='AGUARDANDO_USUARIO')::int waiting,
   max(share_stats.shared_tickets)::int AS shared_tickets,
   max(share_stats.shared_tickets_contributed)::int AS shared_tickets_contributed,
   max(share_stats.shared_contributions)::int AS shared_contributions,
   count(v.ticket_id)::int reviews_count,
   round(avg(v.rating)::numeric,2) AS avg_rating,
   round(avg(v.solution_rating)::numeric,2) AS avg_solution_rating,
   round(avg(v.time_rating)::numeric,2) AS avg_time_rating,
   round((avg(extract(epoch FROM (t.resolved_at-t.created_at))/3600) FILTER(WHERE t.resolved_at IS NOT NULL))::numeric,1) avg_resolution_hours,
   round((avg(extract(epoch FROM (fr.first_response_at-t.created_at))/3600) FILTER(WHERE fr.first_response_at IS NOT NULL))::numeric,1) avg_first_response_hours
   FROM usuarios u LEFT JOIN chamados t ON t.assignee_id=u.id AND ${where}
   LEFT JOIN avaliacoes_chamados v ON v.ticket_id=t.id
   LEFT JOIN LATERAL (
      SELECT min(i.created_at) AS first_response_at FROM interacoes i
      JOIN usuarios author ON author.id=i.author_id
      WHERE i.ticket_id=t.id AND i.kind='MENSAGEM' AND author.role IN ('ADMIN','ANALISTA')
        AND i.author_id<>t.requester_id
   ) fr ON true
   LEFT JOIN LATERAL (
     SELECT count(*)::int shared_tickets,
            count(*) FILTER (WHERE contributions>0)::int shared_tickets_contributed,
            coalesce(sum(contributions),0)::int shared_contributions
     FROM (
       SELECT c.ticket_id,
         (SELECT count(*)::int FROM interacoes i WHERE i.ticket_id=c.ticket_id
            AND i.author_id=u.id AND i.kind='MENSAGEM' AND i.created_at>=c.created_at) AS contributions
       FROM chamados_compartilhados c
       JOIN chamados shared_ticket ON shared_ticket.id=c.ticket_id
       WHERE c.user_id=u.id
         AND ($1::int IS NULL OR shared_ticket.created_at >= now()-($1::int*interval '1 day'))
         AND ($2::text IS NULL OR shared_ticket.company_code=$2)
         AND ($4::text IS NULL OR shared_ticket.category=$4)
     ) shared_rows
   ) share_stats ON true
   WHERE u.role IN ('ADMIN','ANALISTA') AND ($3::bigint IS NULL OR u.id=$3)
   GROUP BY u.id,u.name,u.company_code,u.role
   ORDER BY resolved DESC,total_assigned DESC,u.name`,[...params]),
  pool.query(`SELECT count(*) FILTER(WHERE t.status NOT IN ('RESOLVIDO','CANCELADO') AND t.created_at<now()-interval '24 hours')::int older_24h,
    count(*) FILTER(WHERE t.status NOT IN ('RESOLVIDO','CANCELADO') AND t.created_at<now()-interval '48 hours')::int older_48h,
    count(*) FILTER(WHERE t.status NOT IN ('RESOLVIDO','CANCELADO') AND t.created_at<now()-interval '7 days')::int older_7d
    FROM chamados t WHERE ${where}`,[...params]),
  pool.query(`SELECT
   (SELECT coalesce(json_agg(c ORDER BY c),'[]'::json) FROM (SELECT DISTINCT company_code AS c FROM chamados) companies) AS companies,
   (SELECT coalesce(json_agg(cat ORDER BY cat),'[]'::json) FROM (SELECT DISTINCT category AS cat FROM chamados) categories) AS categories,
   (SELECT coalesce(json_agg(json_build_object('id',id,'name',name,'company_code',company_code) ORDER BY name),'[]'::json) FROM usuarios WHERE role IN ('ADMIN','ANALISTA') AND enabled=true AND (is_test=false OR test_expires_at>now())) AS analysts`),
  pool.query(`SELECT count(v.ticket_id)::int reviews_count,
    round(avg(v.rating)::numeric,2) AS avg_service,
    round(avg(v.solution_rating)::numeric,2) AS avg_solution,
    round(avg(v.time_rating)::numeric,2) AS avg_time
    FROM avaliacoes_chamados v JOIN chamados t ON t.id=v.ticket_id
    WHERE ${where}`,[...params])
 ]);
 res.json({period,filters:{company,analyst:analystRaw,category},filterOptions:filterOptions.rows[0],overview:overall.rows[0],statuses:statuses.rows,daily:daily.rows,
   units:units.rows,categories:categories.rows,priorities:priorities.rows,
   analysts:analysts.rows,aging:aging.rows[0],reviews:reviews.rows[0]});
}));

/* Administração: usuários vinculados ao RH e contas temporárias de teste.
   Nunca existe cadastro público ou senha padrão de administrador. */
app.get('/api/admin/users',auth,manager,safe(async(req,res)=>{
 const r=await pool.query("SELECT id,login,name,email,company_code,role,enabled,is_test,test_expires_at,created_at,(passhash IS NOT NULL) AS activated FROM usuarios ORDER BY name,id");
 res.json(r.rows);
}));
// E-mail de colaborador: operação de suporte disponível a analistas e administradores.
// Nunca permite a um analista alterar credenciais de outro analista ou administrador.
app.patch('/api/users/:id/email',auth,manager,safe(async(req,res)=>{
 const id=Number(req.params.id),email=String(req.body?.email||'').trim().toLowerCase();
 const confirmation=String(req.body?.emailConfirmation||'').trim().toLowerCase();
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({erro:'Usuário inválido'});
 if(email!==confirmation)return res.status(400).json({erro:'Os e-mails informados não coincidem'});
 const target=await pool.query('SELECT id,name,email,role,enabled,is_test FROM usuarios WHERE id=$1',[id]);
 const u=target.rows[0];
 if(!u)return res.status(404).json({erro:'Usuário não localizado'});
 if(u.is_test)return res.status(400).json({erro:'Contas de teste não utilizam e-mail'});
 if(req.user.role!=='ADMIN'&&u.role!=='COLABORADOR')return res.status(403).json({erro:'Somente um administrador pode alterar o e-mail de analistas e administradores'});
 if(!u.enabled)return res.status(409).json({erro:'Ative a conta antes de alterar o e-mail'});
 const valid=await validateEmail(email);
 if(u.email.toLowerCase()===valid)return res.json({ok:true,unchanged:true,email:valid});
 const previous=u.email;
 // Revalidar perfil sob bloqueio: evita mudança simultânea de perfil.
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const locked=await client.query('SELECT role,is_test,enabled,email FROM usuarios WHERE id=$1 FOR UPDATE',[id]);
  if(!locked.rowCount||locked.rows[0].is_test||!locked.rows[0].enabled||
    (req.user.role!=='ADMIN'&&locked.rows[0].role!=='COLABORADOR')){
   throw Object.assign(new Error('Usuário não elegível para alteração de e-mail'),{status:403});
  }
  await client.query('UPDATE usuarios SET email=$1 WHERE id=$2',[valid,id]);
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
 // Mensagem de ciência ao e-mail anterior quando estiver configurado.
 if(previous&&previous.toLowerCase()!==valid){
  send(previous,'Alteração de e-mail | Chamados TI Turin',
   `<p>O endereço de e-mail associado ao login <strong>${esc(u.name)}</strong> foi atualizado pela equipe de TI.</p><p>Se não reconhece a alteração, entre em contato com a TI.</p>`).catch(err=>console.error('Aviso ao endereço anterior não enviado:',err.message));
 }
 res.json({ok:true,email:valid});
}));
app.post('/api/users/:id/password-reset',auth,manager,registrationThrottle,safe(async(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({erro:'Usuário inválido'});
 const q=await pool.query('SELECT id,name,email,login,role,enabled,is_test FROM usuarios WHERE id=$1',[id]);
 const u=q.rows[0];
 if(!u)return res.status(404).json({erro:'Usuário não localizado'});
 if(!u.enabled)return res.status(409).json({erro:'Conta desativada'});
 if(u.is_test)return res.status(400).json({erro:'Contas de teste utilizam a função de senha temporária do administrador'});
 if(req.user.role!=='ADMIN'&&u.role!=='COLABORADOR')return res.status(403).json({erro:'Somente administradores podem redefinir o acesso de outros membros da TI'});
 await validateEmail(u.email);
 const token=await tokenFor(u,'RESET');
 await send(u.email,'Redefinir senha | Chamados TI Turin',
  `<p>Olá, ${esc(u.name)}!</p><p>A equipe de TI solicitou a redefinição da senha da sua conta.</p><p><strong>Login:</strong> ${esc(u.login)}</p><p><a href="${esc(link(token))}">Criar nova senha</a></p><p>Este link é válido por 30 minutos. Se não solicitou, entre em contato com a TI.</p>`);
 res.json({ok:true});
}));
app.patch('/api/admin/users/:id',auth,admin,safe(async(req,res)=>{
 const id=Number(req.params.id),role=String(req.body?.role||''),enabled=req.body?.enabled;
 if(!Number.isSafeInteger(id)||id<1||!['ADMIN','ANALISTA','COLABORADOR'].includes(role)||typeof enabled!=='boolean')return res.status(400).json({erro:'Dados inválidos'});
 if(Number(req.user.id)===id && (!enabled||role!=='ADMIN'))return res.status(409).json({erro:'Não é permitido desativar ou rebaixar sua própria conta'});
 const client=await pool.connect();try{
  await client.query('BEGIN');
  const target=await client.query('SELECT id,role,enabled FROM usuarios WHERE id=$1 FOR UPDATE',[id]);
  if(!target.rowCount){await client.query('ROLLBACK');return res.status(404).json({erro:'Usuário não localizado'});}
  if(target.rows[0].role==='ADMIN'&&(role!=='ADMIN'||!enabled)){
    const admins=await client.query("SELECT count(*)::int AS total FROM usuarios WHERE role='ADMIN' AND enabled=true");
    if(admins.rows[0].total<=1){await client.query('ROLLBACK');return res.status(409).json({erro:'O último administrador ativo não pode ser removido'});}
  }
  await client.query('UPDATE usuarios SET role=$1,enabled=$2 WHERE id=$3',[role,enabled,id]);
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
 res.json({ok:true});
}));
app.post('/api/admin/test-users',auth,admin,registrationThrottle,safe(async(req,res)=>{
 const name=String(req.body?.name||'').trim(),role=String(req.body?.role||'');
 if(name.length<3||name.length>120||!['ADMIN','ANALISTA','COLABORADOR'].includes(role))
   return res.status(400).json({erro:'Informe nome e perfil válido para teste'});
 const temporaryPassword=crypto.randomBytes(16).toString('base64url');
 const passhash=await bcrypt.hash(temporaryPassword,12);
 const loginId=crypto.randomUUID();
 // Campo exigido pelo esquema legado; endereço reservado, não utilizado para enviar e-mail.
 const internalEmail='teste-'+loginId+'@example.invalid';
 const client=await pool.connect();let user;
 try{
  await client.query('BEGIN');
  const login=await allocateLogin(client,name);
  const r=await client.query("INSERT INTO usuarios(company_code,employee_id,employee_lookup,name,email,role,login,passhash,is_test,test_expires_at) VALUES('TESTE',$1,$2,$3,$4,$5,$6,$7,true,now()+interval '7 days') RETURNING id,name,login,role,test_expires_at",['TEST-'+loginId,name,name,internalEmail,role,login,passhash]);
  user=r.rows[0];await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({erro:'Login em uso, tente novamente'});throw e;}finally{client.release();}
 res.set('Cache-Control','no-store');
 res.status(201).json({id:user.id,login:user.login,role:user.role,expiresAt:user.test_expires_at,temporaryPassword});
}));
app.post('/api/admin/test-users/:id/reset-password',auth,admin,registrationThrottle,safe(async(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({erro:'Usuário inválido'});
 const password=crypto.randomBytes(16).toString('base64url'),hash=await bcrypt.hash(password,12);
 const q=await pool.query("UPDATE usuarios SET passhash=$1 WHERE id=$2 AND is_test=true AND enabled=true AND test_expires_at>now() RETURNING id,login",[hash,id]);
 if(!q.rowCount)return res.status(404).json({erro:'Conta de teste inexistente, inativa ou expirada'});
 res.set('Cache-Control','no-store');
 res.json({login:q.rows[0].login,temporaryPassword:password});
}));
app.post('/api/admin/users/:id/invite',auth,admin,registrationThrottle,safe(async(req,res)=>{
 const q=await pool.query('SELECT id,name,email,login,enabled,is_test,test_expires_at FROM usuarios WHERE id=$1',[req.params.id]);
 const u=q.rows[0];if(!u?.enabled)return res.status(404).json({erro:'Usuário não encontrado ou desativado'});
 if(u.is_test)return res.status(400).json({erro:'Contas de teste não usam convites por e-mail. Gere nova senha temporária no painel.'});
 await validateEmail(u.email);
 const token=await tokenFor(u,'CONVITE');
 await send(u.email,'Convite de acesso | Chamados TI Turin',`<p>Olá, ${esc(u.name)}!</p><p>Login: <b>${esc(u.login)}</b></p><p><a href="${esc(link(token))}">Criar ou redefinir senha</a></p><p>Este convite expira em 30 minutos.</p>`);
 res.json({ok:true});
}));
app.post('/api/admin/invite',auth,admin,inviteThrottle,safe(async(req,res)=>{
 const company=String(req.body?.company||''),eid=String(req.body?.employeeId||'');
 const email=String(req.body?.email||'').trim().toLowerCase();
 const role=String(req.body?.role||'ANALISTA');
 if(!['ANALISTA','COLABORADOR'].includes(role))return res.status(400).json({erro:'Perfil inválido'});
 if(email!==String(req.body?.emailConfirmation||'').trim().toLowerCase())return res.status(400).json({erro:'Os dois endereços de e-mail precisam ser iguais.'});
 await validateEmail(email);
 if(!(await alter.companies()).some(c=>c.code===company))return res.status(400).json({erro:'Empresa inválida'});
 const employee=await alter.findActive(company,eid,String(req.body?.employeeName||'').trim());
 if(!employee)return res.status(400).json({erro:'Funcionário ativo não localizado'});
 const existing=await pool.query('SELECT id,email,role FROM usuarios WHERE company_code=$1 AND employee_id=$2',[company,eid]);
 if(existing.rowCount){
   const current=existing.rows[0];
   if(current.email.toLowerCase()!==email)return res.status(409).json({erro:'Este funcionário possui outro e-mail cadastrado. Verifique manualmente antes de alterar.'});
   if(current.role==='ADMIN')return res.status(403).json({erro:'Não é permitido modificar um administrador por convite'});
   if(current.role==='ANALISTA'&&role==='COLABORADOR')return res.status(409).json({erro:'Analista existente não pode ser rebaixado por convite'});
   await pool.query('UPDATE usuarios SET enabled=true,role=$1 WHERE id=$2',[role,current.id]);
 }else{
   const login=await allocateLogin(pool,employee.name);await pool.query('INSERT INTO usuarios(company_code,employee_id,employee_lookup,cpf_hash,login,name,email,role) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[company,eid,employee.lookup||employee.name,employee.cpf?cpfHash(employee.cpf):null,login,employee.name,email,role]);
 }
 const q=await pool.query('SELECT id,email,login FROM usuarios WHERE company_code=$1 AND employee_id=$2',[company,eid]);
 const token=await tokenFor(q.rows[0],'CONVITE');
 await send(email,role==='ANALISTA'?'Convite para equipe de TI | Turin':'Convite de acesso aos chamados | Turin',`<p>${esc(employee.name)}, seu acesso ao portal de chamados da Turin foi autorizado pela equipe de TI.</p><p>Login: <strong>${esc(q.rows[0].login)}</strong></p><p><a href="${esc(link(token))}">Criar senha (válido por 30 minutos)</a></p>`);
 res.json({ok:true});
}));
app.use('/api',(req,res)=>res.status(404).json({erro:'Rota não encontrada'}));app.use(express.static(path.join(__dirname,'../public')));app.get('*',(_req,res)=>res.sendFile(path.join(__dirname,'../public/index.html')));
app.use((err,req,res,next)=>{console.error(err);res.status(err.status|| (err instanceof multer.MulterError?400:500)).json({erro:err instanceof multer.MulterError?err.message:err.status?err.message:'Ocorreu um erro interno. Tente novamente.'});});
// Lembretes em tempo corrido (24h/48h) desde a entrada em AGUARDANDO_USUARIO.
// Bloqueio FOR UPDATE SKIP LOCKED evita que duas instâncias enviem o mesmo aviso.
const REMINDER_INTERVAL_MS=15*60*1000;
let reminderJobRunning=false;
async function sendDueReminders(){
 if(reminderJobRunning)return;
 reminderJobRunning=true;
 try{
  for(let count=0;count<12;count++){
   const client=await pool.connect();
   let hasCandidate=false;
   try{
    await client.query('BEGIN');
    const q=await client.query(`
     SELECT t.id,t.subject,t.waiting_cycle,t.waiting_since,
      u.name AS requester_name,u.email,
      CASE WHEN t.waiting_since<=now()-interval '48 hours' THEN 48 ELSE 24 END AS stage_hours
     FROM chamados t JOIN usuarios u ON u.id=t.requester_id
     WHERE t.status='AGUARDANDO_USUARIO'
       AND t.waiting_since IS NOT NULL
       AND t.waiting_since<=now()-interval '24 hours'
       AND u.enabled=true AND u.is_test=false
       AND nullif(trim(u.email),'') IS NOT NULL
       AND NOT EXISTS(
        SELECT 1 FROM lembretes_aguardando_usuario r
        WHERE r.ticket_id=t.id AND r.waiting_cycle=t.waiting_cycle
          AND r.stage_hours=CASE WHEN t.waiting_since<=now()-interval '48 hours' THEN 48 ELSE 24 END
       )
     ORDER BY t.waiting_since,t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED
    `);
    if(!q.rowCount){await client.query('COMMIT');break;}
    hasCandidate=true;
    const item=q.rows[0],stage=Number(item.stage_hours);
    const elapsed=stage===24?'24 horas':'48 horas';
    const title='Lembrete: aguardamos sua resposta no chamado #'+item.id;
    const html=`<p>Olá, <strong>${esc(item.requester_name)}</strong>!</p><p>O chamado <strong>#${item.id}</strong> — ${esc(item.subject)} — está aguardando sua resposta há pelo menos <strong>${elapsed}</strong>.</p><p>Entre no portal para responder à equipe de TI e permitir a continuidade do atendimento.</p><p><strong>Importante:</strong> o chamado permanece aberto. Este lembrete não cancela nem resolve sua solicitação.</p>`;
    // O e-mail é enviado enquanto o ticket está bloqueado: respostas concorrentes
    // esperam o fim desta transação, evitando disparo para chamados já respondidos.
    await send(item.email,title,html);
    await client.query('INSERT INTO lembretes_aguardando_usuario(ticket_id,waiting_cycle,stage_hours,recipient_email) VALUES($1,$2,$3,$4)',
      [item.id,item.waiting_cycle,stage,item.email]);
    await client.query('COMMIT');
    console.log('Lembrete enviado',JSON.stringify({ticketId:item.id,stageHours:stage}));
   }catch(e){
    try{await client.query('ROLLBACK');}catch(rollbackError){console.error('Falha ao reverter lembrete',rollbackError.message);}
    // Não deixar falha do Brevo repetir envios indefinidamente no mesmo ciclo.
    console.error('Falha ao processar lembrete:',e.message);
    break;
   }finally{client.release();}
   if(!hasCandidate)break;
  }
 }finally{reminderJobRunning=false;}
}
function startReminderScheduler(){
 if(process.env.REMINDERS_ENABLED==='false'){
  console.log('Lembretes de chamados desabilitados por REMINDERS_ENABLED=false');
  return;
 }
 const run=()=>sendDueReminders().catch(e=>console.error('Falha no agendador de lembretes',e.message));
 const startup=setTimeout(run,6000);
 const interval=setInterval(run,REMINDER_INTERVAL_MS);
 startup.unref?.();interval.unref?.();
 console.log('Lembretes 24h/48h ativos (verificação a cada 15 minutos)');
}
async function start(){const c=await pool.connect();try{await c.query(fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8'));}finally{c.release();}app.listen(process.env.PORT||3000,'0.0.0.0',()=>console.log('Chamados TI iniciado'));startReminderScheduler();}
start().catch(e=>{console.error('Falha na inicialização',e);process.exit(1)});
