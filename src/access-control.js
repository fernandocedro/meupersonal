// Authorization primitives for the existing D1 session model.
// Integrate with every protected route before deployment.
export const PERMISSIONS = Object.freeze([
 "dashboard.view","students.view","students.manage","teachers.view","teachers.manage",
 "workouts.view","workouts.manage","sales.view","sales.manage","finance.view","finance.manage",
 "commissions.view","commissions.manage","payouts.view","payouts.manage","plans.view","plans.manage",
 "support.view","support.manage","audit.view","users.view","users.manage","settings.manage"
]);
export async function accessContext(request, env) {
 const match = (request.headers.get("Authorization") || "").match(/^Bearer ([0-9a-f]{64})$/i);
 if (!match) return null;
 const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1]));
 const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
 const user = await env.DB.prepare(`SELECT u.id,u.name,u.role,u.teacher_id,
 CASE WHEN u.role='admin' AND a.user_id IS NOT NULL THEN 1 ELSE 0 END AS super_admin
 FROM sessions s JOIN users u ON u.id=s.user_id
 LEFT JOIN super_admins a ON a.user_id=u.id
 WHERE s.token_hash=? AND u.status='active' AND datetime(s.expires_at)>datetime('now')`).bind(hash).first();
 if (!user) return null;
 const permissions = user.role !== "admin" ? [] : user.super_admin === 1 ? [...PERMISSIONS] :
 (await env.DB.prepare("SELECT permission FROM admin_permissions WHERE user_id=? AND allowed=1").bind(user.id).all()).results.map(r=>r.permission).filter(p=>PERMISSIONS.includes(p));
 return {...user,superAdmin:user.super_admin===1,permissions};
}
export function can(actor, permission) {
 return !!actor && actor.role==="admin" && PERMISSIONS.includes(permission) &&
 (actor.superAdmin===true || actor.permissions.includes(permission));
}
export async function canAccessStudent(env, actor, studentId, permission) {
 if (!actor || !studentId) return false;
 const student=await env.DB.prepare("SELECT id,teacher_id FROM users WHERE id=? AND role='student'").bind(studentId).first();
 if (!student) return false;
 if (actor.role==="student") return actor.id===student.id;
 if (actor.role==="teacher") return student.teacher_id===actor.id;
 return can(actor,permission);
}
// Student ownership is necessary, not sufficient: routes must also check
// action-specific rights and related record ownership.
