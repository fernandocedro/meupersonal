import { accessContext, PERMISSIONS } from "./access-control.js";

const json = (body, status=200) => new Response(JSON.stringify(body), {
 status, headers: {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"}
});

// Returns null for unrelated routes. Mount before legacy route dispatch.
export async function adminRoutes(request, env) {
 const path = new URL(request.url).pathname;
 if (path !== "/api/access" && !path.startsWith("/api/admin/")) return null;
 try {
  const actor = await accessContext(request, env);
  if (!actor) return json({error:"Sessão inválida."},401);
  if (path === "/api/access" && request.method === "GET") {
   return json({user:{id:actor.id,name:actor.name,role:actor.role,superAdmin:actor.superAdmin,permissions:actor.permissions}});
  }
  // Delegation itself is reserved to the Super Admin.
  if (!actor.superAdmin || actor.role !== "admin") return json({error:"Acesso não autorizado."},403);
  if (path === "/api/admin/permissions" && request.method === "GET") {
   const users = await env.DB.prepare(`SELECT u.id,u.name,u.email,u.status,
    CASE WHEN s.user_id IS NULL THEN 0 ELSE 1 END AS superAdmin
    FROM users u LEFT JOIN super_admins s ON s.user_id=u.id WHERE u.role='admin' ORDER BY u.name`).all();
   const permissions = await env.DB.prepare("SELECT user_id,permission,allowed FROM admin_permissions").all();
   return json({catalog:PERMISSIONS,users:users.results.map(u=>({...u,permissions:permissions.results.filter(p=>p.user_id===u.id && p.allowed===1 && PERMISSIONS.includes(p.permission)).map(p=>p.permission)}))});
  }
  if (path === "/api/admin/permissions" && request.method === "PUT") {
   const body = await request.json().catch(()=>null);
   if (!body || typeof body.userId !== "string" || !Array.isArray(body.permissions) ||
       body.permissions.length > PERMISSIONS.length || body.permissions.some(p=>!PERMISSIONS.includes(p))) return json({error:"Permissões inválidas."},400);
   const target = await env.DB.prepare(`SELECT u.id FROM users u LEFT JOIN super_admins s ON s.user_id=u.id
     WHERE u.id=? AND u.role='admin' AND s.user_id IS NULL`).bind(body.userId).first();
   if (!target) return json({error:"Administrador delegado não encontrado."},404);
   const selected = new Set(body.permissions);
   const guard = "EXISTS (SELECT 1 FROM super_admins a JOIN users u ON u.id=a.user_id WHERE a.user_id=? AND u.role='admin' AND u.status='active') AND EXISTS (SELECT 1 FROM users u WHERE u.id=? AND u.role='admin' AND NOT EXISTS (SELECT 1 FROM super_admins a WHERE a.user_id=u.id))";
   const statements = PERMISSIONS.map(p=>env.DB.prepare(`INSERT INTO admin_permissions(user_id,permission,allowed)
      SELECT ?,?,? WHERE ${guard} ON CONFLICT(user_id,permission) DO UPDATE SET allowed=excluded.allowed,updated_at=CURRENT_TIMESTAMP`).bind(target.id,p,selected.has(p)?1:0,actor.id,target.id));
   statements.push(env.DB.prepare(`INSERT INTO audit_logs(id,actor_id,action,entity_type,entity_id,details)
      SELECT ?,?,'permissions.update','user',?,? WHERE ${guard}`).bind(crypto.randomUUID(),actor.id,target.id,JSON.stringify({permissions:[...selected]}),actor.id,target.id));
   const result = await env.DB.batch(statements);
   if (result[result.length-1].meta.changes!==1) return json({error:"Acesso alterado. Tente novamente."},409);
   return json({success:true});
  }
  return json({error:"Rota ou método não disponível."},404);
 } catch {
  return json({error:"Falha ao processar solicitação."},500);
 }
}
