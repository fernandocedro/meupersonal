import { accessContext, can } from "./access-control.js";
import { adminRoutes } from "./admin-routes.js";
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/index.js
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    };
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }
    try {
      const adminResponse = await adminRoutes(request, env);
      if (adminResponse) return adminResponse;
      let scopedActor = null;
      // Temporary fail-closed guard until record-level authorization is integrated.
      const deny = (status=403) => new Response(JSON.stringify({error:"Acesso não autorizado."}), {status,headers:{...corsHeaders,"Content-Type":"application/json","Cache-Control":"no-store"}});
      if (parts[0] === "api" && (parts[1] === "store" || parts[1] === "assessment" || parts[1] === "account")) {
        const actor = await accessContext(request, env);
        if (!actor) return deny(401);
        scopedActor = actor;
        if (parts[1] === "account") {
          if (url.pathname === "/api/account/admins" || url.pathname === "/api/account/users/password") {
            if (!actor.superAdmin) return deny();
          } else if (url.pathname !== "/api/account/password") return deny();
          const body = await request.clone().json().catch(()=>null);
          const own = await env.DB.prepare("SELECT email FROM users WHERE id=?").bind(actor.id).first();
          if (!body || typeof body.email !== "string" || body.email.trim().toLowerCase() !== own?.email.toLowerCase()) return deny();
        }
        if (parts[1] === "assessment" && actor.role !== "student" && !actor.superAdmin) return deny();
        if (parts[1] === "store") {
          const table = parts[2];
          if (table === "users" && request.method === "DELETE") return deny();
          // Legacy global queries and generic writes are not safe for delegated roles.
          if (!actor.superAdmin) {
            const read = request.method === "GET";
            const workoutTables = ["workouts","workout-sessions","workout-starts","completions","workout-completions"];
            const staffRead = actor.role === "teacher" || can(actor,"workouts.view");
            const ownTraining = actor.role === "student" && (
              (request.method === "POST" && ["exercise-loads","workout-starts","completions","workout-completions"].includes(table)) ||
              (request.method === "DELETE" && table === "completions") ||
              (read && table === "exercise-loads"));
            if (!(ownTraining || (read && ((table === "users") || (workoutTables.includes(table) && (actor.role === "student" || staffRead)))))) return deny();
          }
          if (["packages","payments"].includes(table)) return deny();
        }
      }

      if (url.pathname === "/api/account/password" && request.method === "POST") {
        const { email, currentPassword, newPassword } = await request.json();
        if (typeof email !== "string" || typeof currentPassword !== "string" || typeof newPassword !== "string" || !email.trim() || !currentPassword || newPassword.length < 6) {
          return new Response(JSON.stringify({ error: "Informe a senha atual e uma nova senha com pelo menos 6 caracteres." }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const user = await env.DB.prepare(
          "SELECT id, password_hash FROM users WHERE LOWER(email) = LOWER(?) AND role IN ('student', 'teacher', 'admin') AND status = 'active'"
        ).bind(email.trim()).first();
        if (!user || !await verifyPassword(currentPassword, user.password_hash)) {
          return new Response(JSON.stringify({ error: "A senha atual est\xE1 incorreta." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const iterations = 1e5;
        const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(newPassword), "PBKDF2", false, ["deriveBits"]);
        const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
        const passwordHash = `pbkdf2$${iterations}$${toHex(salt)}$${toHex(new Uint8Array(bits))}`;
        await env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(passwordHash, user.id).run();
        return new Response(JSON.stringify({ success: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      if (url.pathname === "/api/account/admins" && request.method === "POST") {
        const { email, currentPassword, name, newEmail, newPassword } = await request.json();
        if (typeof email !== "string" || typeof currentPassword !== "string" || typeof name !== "string" || typeof newEmail !== "string" || typeof newPassword !== "string" || !email.trim() || !currentPassword || !name.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail.trim()) || newPassword.length < 6) {
          return new Response(JSON.stringify({ error: "Informe seus dados de acesso, nome, e-mail v\xE1lido e uma senha inicial com pelo menos 6 caracteres." }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const creator = await env.DB.prepare(
          "SELECT id, password_hash FROM users WHERE LOWER(email) = LOWER(?) AND role = 'admin' AND status = 'active'"
        ).bind(email.trim()).first();
        if (!creator || !await verifyPassword(currentPassword, creator.password_hash)) {
          return new Response(JSON.stringify({ error: "Confirme seu e-mail e senha atual de administrador." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const normalizedEmail = newEmail.trim().toLowerCase();
        const duplicate = await env.DB.prepare(
          "SELECT id FROM users WHERE LOWER(email) = ?"
        ).bind(normalizedEmail).first();
        if (duplicate) {
          return new Response(JSON.stringify({ error: "Este e-mail j\xE1 est\xE1 cadastrado." }), {
            status: 409,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const id = crypto.randomUUID();
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const iterations = 1e5;
        const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(newPassword), "PBKDF2", false, ["deriveBits"]);
        const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
        const passwordHash = `pbkdf2$${iterations}$${toHex(salt)}$${toHex(new Uint8Array(bits))}`;
        await env.DB.prepare(
          "INSERT INTO users (id, name, email, password_hash, role, status) VALUES (?, ?, ?, ?, 'admin', 'active')"
        ).bind(id, name.trim(), normalizedEmail, passwordHash).run();
        return new Response(JSON.stringify({ success: true, item: { id, name: name.trim(), email: normalizedEmail, role: "admin", status: "Ativo" } }), {
          status: 201,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      if (url.pathname === "/api/account/users/password" && request.method === "POST") {
        const { email, currentPassword, userId, newPassword } = await request.json();
        if (typeof email !== "string" || typeof currentPassword !== "string" || typeof userId !== "string" || typeof newPassword !== "string" || !email.trim() || !currentPassword || !userId.trim() || newPassword.length < 6) {
          return new Response(JSON.stringify({ error: "Informe sua senha atual de administrador e uma nova senha com pelo menos 6 caracteres." }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const administrator = await env.DB.prepare(
          "SELECT id, password_hash FROM users WHERE LOWER(email) = LOWER(?) AND role = 'admin' AND status = 'active'"
        ).bind(email.trim()).first();
        if (!administrator || !await verifyPassword(currentPassword, administrator.password_hash)) {
          return new Response(JSON.stringify({ error: "Confirme sua senha atual de administrador." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const target = await env.DB.prepare(
          "SELECT id FROM users WHERE id = ? AND role = 'admin' AND status = 'active'"
        ).bind(userId.trim()).first();
        if (!target) {
          return new Response(JSON.stringify({ error: "Apenas administradores ativos podem ter a senha alterada nesta p\xE1gina." }), {
            status: 404,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const iterations = 1e5;
        const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(newPassword), "PBKDF2", false, ["deriveBits"]);
        const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
        const passwordHash = `pbkdf2$${iterations}$${toHex(salt)}$${toHex(new Uint8Array(bits))}`;
        await env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(passwordHash, target.id).run();
        return new Response(JSON.stringify({ success: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      if (url.pathname === "/api/login" && request.method === "POST") {
        const { email, password } = await request.json();
        if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password) {
          return new Response(JSON.stringify({ error: "Informe e-mail e senha." }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const user = await env.DB.prepare(
          "SELECT id, name, email, role, password_hash FROM users WHERE LOWER(email) = LOWER(?) AND status = 'active'"
        ).bind(email.trim()).first();
        if (!user) {
          return new Response(JSON.stringify({ error: "E-mail ou senha inv\xE1lidos." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        if (!await verifyPassword(password, user.password_hash)) {
          return new Response(JSON.stringify({ error: "E-mail ou senha inv\xE1lidos." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
        const token = toHex(tokenBytes);
        const tokenHash = await hashSessionToken(token);
        await env.DB.prepare("DELETE FROM sessions WHERE datetime(expires_at) <= datetime('now')").run();
        await env.DB.prepare(
          "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+30 days'))"
        ).bind(tokenHash, user.id).run();
        const { password_hash, ...safeUser } = user;
        return new Response(JSON.stringify({ success: true, user: safeUser, token }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      if (url.pathname === "/api/session" && request.method === "GET") {
        const user = await authenticatedUser(request, env);
        if (!user) {
          return new Response(JSON.stringify({ success: false, error: "Sua sess\xE3o expirou. Entre novamente." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ success: true, user: { id: user.id, role: user.role } }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      if (url.pathname === "/api/logout" && request.method === "POST") {
        const token = bearerToken(request);
        if (token) {
          await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await hashSessionToken(token)).run();
        }
        return new Response(JSON.stringify({ success: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      if (url.pathname === "/api/assessment" && request.method === "GET") {
        const user = await authenticatedUser(request, env);
        if (!user) {
          return new Response(JSON.stringify({ success: false, error: "Sua sess\xE3o expirou. Entre novamente." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        if (user.role === "student") {
          const item = await env.DB.prepare(
            "SELECT answers_json, consent_at, updated_at FROM student_assessments WHERE student_id = ?"
          ).bind(user.id).first();
          return new Response(JSON.stringify({ success: true, item: item ? {
            studentId: user.id,
            answers: JSON.parse(item.answers_json),
            consentAt: item.consent_at,
            updatedAt: item.updated_at
          } : null }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        const { results } = await env.DB.prepare(
          "SELECT a.student_id, u.name AS student_name, a.answers_json, a.consent_at, a.updated_at FROM student_assessments a JOIN users u ON u.id = a.student_id WHERE u.status = 'active' ORDER BY u.name"
        ).all();
        return new Response(JSON.stringify({ success: true, items: results.map((item) => ({
          studentId: item.student_id,
          studentName: item.student_name,
          answers: JSON.parse(item.answers_json),
          consentAt: item.consent_at,
          updatedAt: item.updated_at
        })) }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      if (url.pathname === "/api/assessment" && request.method === "PUT") {
        const user = await authenticatedUser(request, env);
        if (!user) {
          return new Response(JSON.stringify({ success: false, error: "Sua sess\xE3o expirou. Entre novamente." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        if (user.role !== "student") {
          return new Response(JSON.stringify({ success: false, error: "Somente alunos podem preencher a avalia\xE7\xE3o." }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const body = await request.json();
        const answers = body?.answers;
        const choiceValues = {
          goal: ["saude", "emagrecimento", "massa", "condicionamento", "mobilidade", "outro"],
          experience: ["iniciante", "intermediario", "avancado"],
          hasCondition: ["no", "yes", "unsure"],
          usesMedication: ["no", "yes", "unsure"],
          hasInjury: ["no", "yes"],
          hadSurgery: ["no", "yes"],
          hasRestriction: ["no", "yes", "unsure"]
        };
        const textFields = ["conditionDetails", "medicationDetails", "injuryDetails", "surgeryDetails", "restrictionDetails", "notes"];
        const choicesValid = answers && typeof answers === "object" && !Array.isArray(answers) && Object.entries(choiceValues).every(([key, values]) => values.includes(answers[key])) && textFields.every((key) => typeof answers[key] === "string" && answers[key].length <= 2e3) && answers.consent === true;
        if (!choicesValid) {
          return new Response(JSON.stringify({ success: false, error: "Preencha as respostas obrigat\xF3rias e confirme o aviso de consentimento." }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        const safeAnswers = Object.fromEntries([...Object.keys(choiceValues), ...textFields].map((key) => [key, answers[key].trim?.() ?? answers[key]]));
        safeAnswers.consent = true;
        await env.DB.prepare(
          "INSERT INTO student_assessments (student_id, answers_json, consent_at, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), CURRENT_TIMESTAMP) ON CONFLICT(student_id) DO UPDATE SET answers_json = excluded.answers_json, consent_at = excluded.consent_at, updated_at = CURRENT_TIMESTAMP"
        ).bind(user.id, JSON.stringify(safeAnswers)).run();
        return new Response(JSON.stringify({ success: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      if (parts[0] === "api" && parts[1] === "store") {
        const table = parts[2];
        const targetId = parts[3];
        const allowedTables = ["users", "workouts", "completions", "workout-completions", "workout-starts", "workout-sessions", "exercise-loads", "messages", "packages", "payments"];
        if (!allowedTables.includes(table)) {
          return new Response(JSON.stringify({ error: "Tabela inv\xE1lida" }), { status: 400, headers: corsHeaders });
        }
        const userActor = table === "users" ? scopedActor : null;
        const studentScope = (column) => {
          if (scopedActor.superAdmin || can(scopedActor,"workouts.view")) return {sql:"1=1",args:[]};
          if (scopedActor.role === "teacher") return {sql:column+" IN (SELECT id FROM users WHERE role='student' AND teacher_id=?)",args:[scopedActor.id]};
          return {sql:column+" = ?",args:[scopedActor.id]};
        };
        if (table === "users" && !userActor) {
          return new Response(JSON.stringify({ error: "Fa\xE7a login para acessar os dados dos alunos." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        if (table === "users" && request.method === "GET") {
          if (!["admin", "teacher", "student"].includes(userActor.role)) {
            return new Response(JSON.stringify({ error: "Voc\xEA n\xE3o tem permiss\xE3o para acessar esses dados." }), {
              status: 403,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const actor = scopedActor;
          const clauses = ["id = ?"];
          const args = [actor.id];
          if (actor.superAdmin) { clauses.push("1=1"); }
          else if (actor.role === "teacher") { clauses.push("(role='student' AND teacher_id=?)"); args.push(actor.id); }
          else if (actor.role === "admin") {
            if (can(actor,"students.view")) clauses.push("role='student'");
            if (can(actor,"teachers.view")) clauses.push("role='teacher'");
            if (can(actor,"users.view")) clauses.push("role='admin'");
          }
          const where = clauses.join(" OR ");
          const usersQuery = env.DB.prepare("SELECT id,name,email,role,status FROM users WHERE "+where+" ORDER BY rowid").bind(...args);
          const { results } = await usersQuery.all();
          const profilesQuery = env.DB.prepare("SELECT user_id,address,phone,height_cm,weight_kg,birth_date,growth_reference_sex,shoulder_cm,chest_cm,arm_cm,forearm_cm,waist_cm,hip_cm,thigh_cm,photo FROM user_profiles WHERE user_id IN (SELECT id FROM users WHERE "+where+")").bind(...args);
          const { results: profiles } = await profilesQuery.all();
          const profilesByUser = new Map(profiles.map((profile) => [profile.user_id, profile]));
          return new Response(JSON.stringify(results.map((user) => ({
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            status: { active: "Ativo", pending: "Pendente", blocked: "Bloqueado" }[user.status] || user.status,
            address: profilesByUser.get(user.id)?.address || "",
            height: storedHeightToMeters(profilesByUser.get(user.id)?.height_cm),
            weight: profilesByUser.get(user.id)?.weight_kg ?? "",
            birthDate: profilesByUser.get(user.id)?.birth_date || "",
            growthReferenceSex: profilesByUser.get(user.id)?.growth_reference_sex || "",
            shoulder: profilesByUser.get(user.id)?.shoulder_cm ?? "",
            chest: profilesByUser.get(user.id)?.chest_cm ?? "",
            arm: profilesByUser.get(user.id)?.arm_cm ?? "",
            forearm: profilesByUser.get(user.id)?.forearm_cm ?? "",
            waist: profilesByUser.get(user.id)?.waist_cm ?? "",
            hip: profilesByUser.get(user.id)?.hip_cm ?? "",
            thigh: profilesByUser.get(user.id)?.thigh_cm ?? "",
            photo: profilesByUser.get(user.id)?.photo || "",
            phone: profilesByUser.get(user.id)?.phone || ""
          }))), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "users" && request.method === "POST") {
          if (!["admin", "teacher"].includes(userActor.role)) {
            return new Response(JSON.stringify({ error: "Somente a equipe pode cadastrar alunos." }), {
              status: 403,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const item = await request.json();
          const id = String(item.id || crypto.randomUUID()).trim();
          const name = String(item.name || "").trim();
          const email = String(item.email || "").trim().toLowerCase();
          const password = String(item.password || "");
          const status = { Ativo: "active", Pendente: "pending", Bloqueado: "blocked" }[item.status] || item.status || "active";
          const address = String(item.address || "").trim() || null;
          const heightMeters = parseMeasurement(item.height);
          const height = heightMeters === null ? null : heightMeters * 100;
          const weight = parseMeasurement(item.weight);
          const birthDate = String(item.birthDate || "").trim() || null;
          const growthReferenceSex = String(item.growthReferenceSex || "").trim().toLowerCase() || null;
          const shoulder = parseMeasurement(item.shoulder);
          const chest = parseMeasurement(item.chest);
          const arm = parseMeasurement(item.arm);
          const forearm = parseMeasurement(item.forearm);
          const waist = parseMeasurement(item.waist);
          const hip = parseMeasurement(item.hip);
          const thigh = parseMeasurement(item.thigh);
          if (!id || !name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 6 || !["active", "pending", "blocked"].includes(status) || !validBirthDate(birthDate) || !validGrowthReferenceSex(growthReferenceSex) || !validMeasurement(heightMeters) || !validMeasurement(weight) || !validMeasurement(shoulder) || !validMeasurement(chest) || !validMeasurement(arm) || !validMeasurement(forearm) || !validMeasurement(waist) || !validMeasurement(hip) || !validMeasurement(thigh)) {
            return new Response(JSON.stringify({ error: "Confira nome, e-mail, senha, status, data de nascimento e medidas do aluno. As medidas devem ser n\xFAmeros maiores que zero." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const duplicate = await env.DB.prepare(
            "SELECT id FROM users WHERE LOWER(email) = ?"
          ).bind(email).first();
          if (duplicate) {
            return new Response(JSON.stringify({ error: "Este e-mail j\xE1 est\xE1 cadastrado." }), {
              status: 409,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const salt = crypto.getRandomValues(new Uint8Array(16));
          const iterations = 1e5;
          const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
          const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
          const passwordHash = `pbkdf2$${iterations}$${toHex(salt)}$${toHex(new Uint8Array(bits))}`;
          await env.DB.batch([
            env.DB.prepare(
              "INSERT INTO users (id, name, email, password_hash, role, status) VALUES (?, ?, ?, ?, ?, ?)"
            ).bind(id, name, email, passwordHash, "student", status),
            env.DB.prepare(
              "INSERT INTO user_profiles (user_id, address, phone, height_cm, weight_kg, birth_date, growth_reference_sex, shoulder_cm, chest_cm, arm_cm, forearm_cm, waist_cm, hip_cm, thigh_cm, photo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ).bind(id, address, String(item.phone || "").trim() || null, height, weight, birthDate, growthReferenceSex, shoulder, chest, arm, forearm, waist, hip, thigh, String(item.photo || "") || null)
          ]);
          return new Response(JSON.stringify({ success: true, item: { id, name, email, role: "student", status: item.status || "Ativo", address: address || "", height: heightMeters ?? "", weight: weight ?? "", birthDate: birthDate || "", growthReferenceSex: growthReferenceSex || "", shoulder: shoulder ?? "", chest: chest ?? "", arm: arm ?? "", forearm: forearm ?? "", waist: waist ?? "", hip: hip ?? "", thigh: thigh ?? "" } }), {
            status: 201,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        if (table === "users" && request.method === "PUT" && targetId) {
          const patch = await request.json();
          const existing = await env.DB.prepare(
            "SELECT id, status FROM users WHERE id = ? AND role = 'student'"
          ).bind(targetId).first();
          if (!existing) {
            return new Response(JSON.stringify({ error: "Aluno n\xE3o encontrado." }), {
              status: 404,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const canManageStudent = ["admin", "teacher"].includes(userActor.role);
          const isOwnStudentProfile = userActor.role === "student" && userActor.id === targetId;
          if (!canManageStudent && !isOwnStudentProfile) {
            return new Response(JSON.stringify({ error: "Voc\xEA n\xE3o tem permiss\xE3o para alterar este perfil." }), {
              status: 403,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          if (isOwnStudentProfile && String(patch.password || "")) {
            return new Response(JSON.stringify({ error: "Use a op\xE7\xE3o de altera\xE7\xE3o de senha da sua conta." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const name = String(patch.name || "").trim();
          const status = isOwnStudentProfile ? existing.status : { Ativo: "active", Pendente: "pending", Bloqueado: "blocked" }[patch.status] || patch.status || "active";
          const address = String(patch.address || "").trim() || null;
          const heightMeters = parseMeasurement(patch.height);
          const height = heightMeters === null ? null : heightMeters * 100;
          const weight = parseMeasurement(patch.weight);
          const birthDate = String(patch.birthDate || "").trim() || null;
          const growthReferenceSex = String(patch.growthReferenceSex || "").trim().toLowerCase() || null;
          const shoulder = parseMeasurement(patch.shoulder);
          const chest = parseMeasurement(patch.chest);
          const arm = parseMeasurement(patch.arm);
          const forearm = parseMeasurement(patch.forearm);
          const waist = parseMeasurement(patch.waist);
          const hip = parseMeasurement(patch.hip);
          const thigh = parseMeasurement(patch.thigh);
          if (!name || !["active", "pending", "blocked"].includes(status) || !validBirthDate(birthDate) || !validGrowthReferenceSex(growthReferenceSex) || !validMeasurement(heightMeters) || !validMeasurement(weight) || !validMeasurement(shoulder) || !validMeasurement(chest) || !validMeasurement(arm) || !validMeasurement(forearm) || !validMeasurement(waist) || !validMeasurement(hip) || !validMeasurement(thigh)) {
            return new Response(JSON.stringify({ error: "Confira nome, status, data de nascimento e medidas do aluno. As medidas devem ser n\xFAmeros maiores que zero." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const statements = [
            env.DB.prepare(
              "UPDATE users SET name = ?, status = ? WHERE id = ?"
            ).bind(name, status, targetId),
            env.DB.prepare(
              "INSERT INTO user_profiles (user_id, address, phone, height_cm, weight_kg, birth_date, growth_reference_sex, shoulder_cm, chest_cm, arm_cm, forearm_cm, waist_cm, hip_cm, thigh_cm, photo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET address = excluded.address, phone = excluded.phone, height_cm = excluded.height_cm, weight_kg = excluded.weight_kg, birth_date = excluded.birth_date, growth_reference_sex = excluded.growth_reference_sex, shoulder_cm = excluded.shoulder_cm, chest_cm = excluded.chest_cm, arm_cm = excluded.arm_cm, forearm_cm = excluded.forearm_cm, waist_cm = excluded.waist_cm, hip_cm = excluded.hip_cm, thigh_cm = excluded.thigh_cm, photo = excluded.photo, updated_at = CURRENT_TIMESTAMP"
            ).bind(targetId, address, String(patch.phone || "").trim() || null, height, weight, birthDate, growthReferenceSex, shoulder, chest, arm, forearm, waist, hip, thigh, String(patch.photo || "") || null)
          ];
          if (String(patch.password || "")) {
            const password = String(patch.password);
            if (password.length < 6) {
              return new Response(JSON.stringify({ error: "A senha precisa ter pelo menos 6 caracteres." }), {
                status: 400,
                headers: { ...corsHeaders, "Content-Type": "application/json" }
              });
            }
            const salt = crypto.getRandomValues(new Uint8Array(16));
            const iterations = 1e5;
            const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
            const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
            const passwordHash = `pbkdf2$${iterations}$${toHex(salt)}$${toHex(new Uint8Array(bits))}`;
            statements.push(env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(passwordHash, targetId));
          }
          await env.DB.batch(statements);
          return new Response(JSON.stringify({ success: true }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "messages" && request.method === "GET") {
          const { results } = await env.DB.prepare(
            "SELECT m.id, m.user_id, m.sender_id, m.text, m.created_at, m.responded_at, sender.name AS sender_name, sender.role AS sender_role, student.name AS student_name FROM messages m JOIN users sender ON sender.id = m.sender_id JOIN users student ON student.id = m.user_id ORDER BY m.created_at, m.rowid"
          ).all();
          return new Response(JSON.stringify(results.map((message) => ({
            id: message.id,
            userId: message.user_id,
            senderId: message.sender_id,
            senderName: message.sender_name,
            studentName: message.student_name,
            text: message.text,
            createdAt: message.created_at,
            respondedAt: message.responded_at,
            status: message.sender_role === "student" ? message.responded_at ? "responded" : "pending" : "response"
          }))), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "messages" && request.method === "POST") {
          const item = await request.json();
          const userId = String(item.userId || "").trim();
          const senderId = String(item.senderId || "").trim();
          const text = String(item.text || "").trim();
          if (!userId || !senderId || !text) {
            return new Response(JSON.stringify({ error: "Aluno, remetente e texto da mensagem s\xE3o obrigat\xF3rios." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const student = await env.DB.prepare(
            "SELECT id, name FROM users WHERE id = ? AND role = 'student'"
          ).bind(userId).first();
          const sender = await env.DB.prepare(
            "SELECT id, name, role FROM users WHERE id = ?"
          ).bind(senderId).first();
          if (!student || !sender || !["student", "teacher", "admin"].includes(sender.role)) {
            return new Response(JSON.stringify({ error: "Aluno ou remetente n\xE3o encontrado." }), {
              status: 404,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          if (sender.role === "student" && sender.id !== student.id) {
            return new Response(JSON.stringify({ error: "O aluno s\xF3 pode enviar mensagens para a pr\xF3pria conversa." }), {
              status: 403,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const messageId = String(item.id || crypto.randomUUID());
          const statements = [];
          if (sender.role === "teacher" || sender.role === "admin") {
            statements.push(env.DB.prepare(
              "UPDATE messages SET responded_at = CURRENT_TIMESTAMP WHERE user_id = ? AND responded_at IS NULL AND sender_id != ?"
            ).bind(student.id, sender.id));
          }
          statements.push(env.DB.prepare(
            "INSERT INTO messages (id, user_id, sender_id, text) VALUES (?, ?, ?, ?)"
          ).bind(messageId, student.id, sender.id, text));
          await env.DB.batch(statements);
          return new Response(JSON.stringify({ success: true, item: {
            id: messageId,
            userId: student.id,
            studentName: student.name,
            senderId: sender.id,
            senderName: sender.name,
            text,
            status: sender.role === "student" ? "pending" : "responded"
          } }), { status: 201, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "workout-sessions" && request.method === "GET") {
          const scope = studentScope("ws.student_id");
          const { results } = await env.DB.prepare(
            "SELECT ws.id, ws.student_id, ws.workout_id, ws.started_at, ws.completed_at, w.title AS workout_title FROM workout_sessions ws LEFT JOIN workouts w ON w.id = ws.workout_id WHERE "+scope.sql+" ORDER BY ws.started_at DESC, ws.rowid DESC"
          ).bind(...scope.args).all();
          return new Response(JSON.stringify(results.map((row) => ({
            id: row.id,
            userId: row.student_id,
            workoutId: row.workout_id,
            workoutTitle: row.workout_title || "Treino removido",
            startedAt: row.started_at,
            completedAt: row.completed_at
          }))), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "exercise-loads" && request.method === "GET") {
          const studentId = url.searchParams.get("userId");
          if (scopedActor.role === "student" && studentId !== scopedActor.id) return deny();
          if (!studentId) {
            return new Response(JSON.stringify({ error: "Informe o aluno para consultar os pesos." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const { results } = await env.DB.prepare(
            "SELECT l.id, l.student_id, l.workout_id, l.exercise_id, l.weight_kg, l.updated_at FROM workout_exercise_loads l JOIN exercises e ON e.id = l.exercise_id AND e.workout_id = l.workout_id JOIN workouts w ON w.id = l.workout_id AND w.student_id = l.student_id WHERE l.student_id = ? ORDER BY l.updated_at DESC"
          ).bind(studentId).all();
          return new Response(JSON.stringify(results.map((row) => ({
            id: row.id,
            userId: row.student_id,
            workoutId: row.workout_id,
            exerciseId: row.exercise_id,
            weightKg: row.weight_kg,
            updatedAt: row.updated_at
          }))), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "exercise-loads" && request.method === "POST") {
          const body = await request.json();
          const item = body && typeof body === "object" && !Array.isArray(body) ? body : {};
          const studentId = String(item.userId || "").trim();
          if (scopedActor.role === "student" && studentId !== scopedActor.id) return deny();
          const workoutId = String(item.workoutId || "").trim();
          const exerciseId = String(item.exerciseId || "").trim();
          const validWeightType = item.weightKg === null || typeof item.weightKg === "number" || typeof item.weightKg === "string";
          const weightKg = item.weightKg === null || typeof item.weightKg === "string" && !item.weightKg.trim() ? null : Number(item.weightKg);
          if (!studentId || !workoutId || !exerciseId || !validWeightType || weightKg !== null && (!Number.isFinite(weightKg) || weightKg < 0)) {
            return new Response(JSON.stringify({ error: "Informe o exerc\xEDcio e um peso v\xE1lido em kg (zero ou maior)." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const exercise = await env.DB.prepare(
            "SELECT e.id FROM exercises e JOIN workouts w ON w.id = e.workout_id JOIN users u ON u.id = w.student_id WHERE e.id = ? AND w.id = ? AND w.student_id = ? AND w.active = 1 AND u.role = 'student' AND u.status = 'active'"
          ).bind(exerciseId, workoutId, studentId).first();
          if (!exercise) {
            return new Response(JSON.stringify({ error: "Este exerc\xEDcio n\xE3o pertence ao treino ativo do aluno." }), {
              status: 404,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const loadId = `${studentId}:${exerciseId}`;
          await env.DB.prepare(
            "INSERT INTO workout_exercise_loads (id, student_id, workout_id, exercise_id, weight_kg, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(student_id, exercise_id) DO UPDATE SET workout_id = excluded.workout_id, weight_kg = excluded.weight_kg, updated_at = CURRENT_TIMESTAMP"
          ).bind(loadId, studentId, workoutId, exerciseId, weightKg).run();
          const saved = await env.DB.prepare(
            "SELECT id, student_id, workout_id, exercise_id, weight_kg, updated_at FROM workout_exercise_loads WHERE student_id = ? AND exercise_id = ?"
          ).bind(studentId, exerciseId).first();
          return new Response(JSON.stringify({ success: true, item: {
            id: saved.id,
            userId: saved.student_id,
            workoutId: saved.workout_id,
            exerciseId: saved.exercise_id,
            weightKg: saved.weight_kg,
            updatedAt: saved.updated_at
          } }), { status: 201, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "workout-starts" && request.method === "GET") {
          const scope = studentScope("student_id");
          const { results } = await env.DB.prepare(
            "SELECT id, student_id, workout_id, started_at FROM workout_starts WHERE "+scope.sql+" ORDER BY started_at"
          ).bind(...scope.args).all();
          return new Response(JSON.stringify(results.map((row) => ({
            id: row.id,
            userId: row.student_id,
            workoutId: row.workout_id,
            startedAt: row.started_at
          }))), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "workout-starts" && request.method === "POST") {
          const item = await request.json();
          const studentId = String(item.studentId || item.userId || "").trim();
          if (scopedActor.role === "student" && studentId !== scopedActor.id) return deny();
          const workoutId = String(item.workoutId || "").trim();
          const workout = await env.DB.prepare(
            "SELECT id FROM workouts WHERE id = ? AND student_id = ? AND active = 1"
          ).bind(workoutId, studentId).first();
          if (!studentId || !workoutId || !workout) {
            return new Response(JSON.stringify({ error: "Treino n\xE3o encontrado para este aluno." }), {
              status: 404,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          await env.DB.batch([
            env.DB.prepare(
              "DELETE FROM exercise_completions WHERE student_id = ? AND exercise_id IN (SELECT id FROM exercises WHERE workout_id = ?)"
            ).bind(studentId, workoutId),
            env.DB.prepare(
              "DELETE FROM workout_completions WHERE student_id = ? AND workout_id = ?"
            ).bind(studentId, workoutId),
            env.DB.prepare(
              "INSERT INTO workout_starts (id, student_id, workout_id) VALUES (?, ?, ?) ON CONFLICT(student_id, workout_id) DO UPDATE SET started_at = CURRENT_TIMESTAMP"
            ).bind(crypto.randomUUID(), studentId, workoutId),
            env.DB.prepare(
              "INSERT INTO workout_sessions (id, student_id, workout_id, started_at) SELECT ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE NOT EXISTS (SELECT 1 FROM workout_sessions WHERE student_id = ? AND workout_id = ? AND completed_at IS NULL)"
            ).bind(crypto.randomUUID(), studentId, workoutId, studentId, workoutId)
          ]);
          const start = await env.DB.prepare(
            "SELECT id, student_id, workout_id, started_at FROM workout_starts WHERE student_id = ? AND workout_id = ?"
          ).bind(studentId, workoutId).first();
          return new Response(JSON.stringify({ success: true, start: {
            id: start.id,
            userId: start.student_id,
            workoutId: start.workout_id,
            startedAt: start.started_at
          } }), { status: 201, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "completions" && request.method === "GET") {
          const scope = studentScope("ec.student_id");
          const { results } = await env.DB.prepare(
            "SELECT ec.student_id, ec.exercise_id, ec.completed_at, e.workout_id FROM exercise_completions ec JOIN exercises e ON e.id = ec.exercise_id WHERE "+scope.sql
          ).bind(...scope.args).all();
          const items = results.map((row) => ({
            id: `${row.student_id}:${row.exercise_id}`,
            userId: row.student_id,
            workoutId: row.workout_id,
            exerciseId: row.exercise_id,
            completedAt: row.completed_at
          }));
          return new Response(JSON.stringify(items), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "completions" && request.method === "POST") {
          const item = await request.json();
          const studentId = String(item.userId || "").trim();
          if (scopedActor.role === "student" && studentId !== scopedActor.id) return deny();
          const exerciseId = String(item.exerciseId || "").trim();
          if (!studentId || !exerciseId) {
            return new Response(JSON.stringify({ error: "Aluno e exerc\xEDcio s\xE3o obrigat\xF3rios." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const exercise = await env.DB.prepare(
            "SELECT e.id, e.workout_id FROM exercises e JOIN workouts w ON w.id = e.workout_id WHERE e.id = ? AND w.student_id = ? AND w.active = 1"
          ).bind(exerciseId, studentId).first();
          if (!exercise) {
            return new Response(JSON.stringify({ error: "Exerc\xEDcio n\xE3o encontrado." }), {
              status: 404,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          await env.DB.batch([
            env.DB.prepare(
              "INSERT INTO workout_starts (id, student_id, workout_id) VALUES (?, ?, ?) ON CONFLICT(student_id, workout_id) DO NOTHING"
            ).bind(crypto.randomUUID(), studentId, exercise.workout_id),
            env.DB.prepare(
              "INSERT INTO workout_sessions (id, student_id, workout_id, started_at) SELECT ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE NOT EXISTS (SELECT 1 FROM workout_sessions WHERE student_id = ? AND workout_id = ? AND completed_at IS NULL)"
            ).bind(crypto.randomUUID(), studentId, exercise.workout_id, studentId, exercise.workout_id),
            env.DB.prepare(
              "INSERT INTO exercise_completions (id, student_id, exercise_id) VALUES (?, ?, ?) ON CONFLICT(student_id, exercise_id) DO NOTHING"
            ).bind(`${studentId}:${exerciseId}`, studentId, exerciseId)
          ]);
          const start = await env.DB.prepare(
            "SELECT started_at FROM workout_starts WHERE student_id = ? AND workout_id = ?"
          ).bind(studentId, exercise.workout_id).first();
          return new Response(JSON.stringify({ success: true, item: { ...item, id: `${studentId}:${exerciseId}`, workoutId: exercise.workout_id } }), {
            status: 201,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        if (table === "completions" && request.method === "DELETE" && targetId) {
          const separator = targetId.indexOf(":");
          if (separator <= 0 || separator === targetId.length - 1) {
            return new Response(JSON.stringify({ error: "Conclus\xE3o inv\xE1lida." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const studentId = targetId.slice(0, separator);
          if (scopedActor.role === "student" && studentId !== scopedActor.id) return deny();
          const exerciseId = targetId.slice(separator + 1);
          await env.DB.prepare(
            "DELETE FROM exercise_completions WHERE student_id = ? AND exercise_id = ?"
          ).bind(studentId, exerciseId).run();
          return new Response(JSON.stringify({ success: true }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "workout-completions" && request.method === "GET") {
          const scope = studentScope("wc.student_id");
          const { results } = await env.DB.prepare(
            "SELECT wc.id, wc.student_id, wc.workout_id, wc.completed_at, ws.started_at FROM workout_completions wc LEFT JOIN workout_starts ws ON ws.student_id = wc.student_id AND ws.workout_id = wc.workout_id WHERE "+scope.sql+" ORDER BY wc.completed_at"
          ).bind(...scope.args).all();
          return new Response(JSON.stringify(results.map((row) => ({
            id: row.id,
            userId: row.student_id,
            workoutId: row.workout_id,
            startedAt: row.started_at,
            completedAt: row.completed_at
          }))), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "workout-completions" && request.method === "POST") {
          const item = await request.json();
          const studentId = String(item.studentId || item.userId || "").trim();
          if (scopedActor.role === "student" && studentId !== scopedActor.id) return deny();
          const workoutId = String(item.workoutId || "").trim();
          if (!studentId || !workoutId) {
            return new Response(JSON.stringify({ error: "Aluno e treino s\xE3o obrigat\xF3rios." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const workout = await env.DB.prepare(
            "SELECT id FROM workouts WHERE id = ? AND student_id = ? AND active = 1"
          ).bind(workoutId, studentId).first();
          if (!workout) {
            return new Response(JSON.stringify({ error: "Treino n\xE3o encontrado para este aluno." }), {
              status: 404,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const completionId = String(item.id || crypto.randomUUID());
          await env.DB.batch([
            env.DB.prepare(
              "UPDATE workout_sessions SET completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = (SELECT id FROM workout_sessions WHERE student_id = ? AND workout_id = ? AND completed_at IS NULL ORDER BY started_at DESC LIMIT 1)"
            ).bind(studentId, workoutId),
            env.DB.prepare(
              "INSERT INTO workout_completions (id, student_id, workout_id) VALUES (?, ?, ?) ON CONFLICT(student_id, workout_id) DO UPDATE SET completed_at = CURRENT_TIMESTAMP"
            ).bind(completionId, studentId, workoutId)
          ]);
          const completion = await env.DB.prepare(
            "SELECT id, student_id, workout_id, completed_at FROM workout_completions WHERE student_id = ? AND workout_id = ?"
          ).bind(studentId, workoutId).first();
          const start = await env.DB.prepare(
            "SELECT started_at FROM workout_starts WHERE student_id = ? AND workout_id = ?"
          ).bind(studentId, workoutId).first();
          return new Response(JSON.stringify({ success: true, completion: {
            id: completion.id,
            userId: completion.student_id,
            workoutId: completion.workout_id,
            startedAt: start?.started_at || null,
            completedAt: completion.completed_at
          } }), { status: 201, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "workouts" && request.method === "GET") {
          const scope = studentScope("student_id");
          const { results: workouts } = await env.DB.prepare(
            "SELECT id, student_id, teacher_id, title, training_day, instructions, active, created_at FROM workouts WHERE "+scope.sql+" ORDER BY created_at ASC, rowid ASC"
          ).bind(...scope.args).all();
          const { results: exercises } = await env.DB.prepare(
            "SELECT id, workout_id, name, sets, reps, rest_seconds, video_url, sort_order FROM exercises WHERE workout_id IN (SELECT id FROM workouts WHERE "+scope.sql+") ORDER BY sort_order"
          ).bind(...scope.args).all();
          const exercisesByWorkout = /* @__PURE__ */ new Map();
          for (const exercise of exercises) {
            const list = exercisesByWorkout.get(exercise.workout_id) || [];
            list.push({
              id: exercise.id,
              name: exercise.name,
              sets: exercise.sets,
              reps: exercise.reps,
              rest: exercise.rest_seconds ? `${exercise.rest_seconds} segundos` : "",
              video: exercise.video_url || ""
            });
            exercisesByWorkout.set(exercise.workout_id, list);
          }
          const items = workouts.map((workout) => ({
            id: workout.id,
            userId: workout.student_id,
            teacherId: workout.teacher_id,
            title: workout.title,
            day: workout.training_day || "",
            notes: workout.instructions || "",
            active: workout.active,
            createdAt: workout.created_at,
            exercises: exercisesByWorkout.get(workout.id) || []
          }));
          return new Response(JSON.stringify(items), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        if (table === "workouts" && request.method === "POST") {
          const item = await request.json();
          const studentId = String(item.userId || item.studentId || "").trim();
          const teacherId = String(item.teacherId || "").trim();
          const title = String(item.title || "").trim();
          const exercises = Array.isArray(item.exercises) ? item.exercises : [];
          if (!studentId || !teacherId || !title || exercises.length === 0) {
            return new Response(JSON.stringify({ error: "Aluno, professor, t\xEDtulo e pelo menos um exerc\xEDcio s\xE3o obrigat\xF3rios." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const student = await env.DB.prepare(
            "SELECT id FROM users WHERE id = ? AND role = 'student' AND status = 'active'"
          ).bind(studentId).first();
          const teacher = await env.DB.prepare(
            "SELECT id FROM users WHERE id = ? AND role IN ('teacher', 'admin') AND status = 'active'"
          ).bind(teacherId).first();
          if (!student || !teacher) {
            return new Response(JSON.stringify({ error: "Aluno ou professor n\xE3o encontrado ou inativo." }), {
              status: 404,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const workoutId = String(item.id || crypto.randomUUID());
          const normalizedExercises = exercises.map((exercise, index) => ({
            id: String(exercise.id || crypto.randomUUID()),
            name: String(exercise.name || "").trim(),
            sets: Number.parseInt(exercise.sets, 10) || null,
            reps: String(exercise.reps || "").trim() || null,
            restSeconds: parseRestSeconds(exercise.rest),
            videoUrl: String(exercise.video || "").trim() || null,
            sortOrder: index
          }));
          if (normalizedExercises.some((exercise) => !exercise.name)) {
            return new Response(JSON.stringify({ error: "Todos os exerc\xEDcios precisam ter um nome." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const statements = [env.DB.prepare(
            "INSERT INTO workouts (id, student_id, teacher_id, title, training_day, instructions) VALUES (?, ?, ?, ?, ?, ?)"
          ).bind(workoutId, studentId, teacherId, title, String(item.day || "").trim() || null, String(item.notes || "").trim() || null)];
          for (const exercise of normalizedExercises) {
            statements.push(env.DB.prepare(
              "INSERT INTO exercises (id, workout_id, name, sets, reps, rest_seconds, video_url, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            ).bind(exercise.id, workoutId, exercise.name, exercise.sets, exercise.reps, exercise.restSeconds, exercise.videoUrl, exercise.sortOrder));
          }
          await env.DB.batch(statements);
          return new Response(JSON.stringify({ success: true, item: { ...item, id: workoutId, userId: studentId, teacherId, title } }), {
            status: 201,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        if (request.method === "PUT" && targetId) {
          const patch = await request.json();
          if (table === "workouts") {
            const studentId = String(patch.userId || patch.studentId || "").trim();
            const teacherId = String(patch.teacherId || "").trim();
            const title = String(patch.title || "").trim();
            const exercises = Array.isArray(patch.exercises) ? patch.exercises : [];
            if (!studentId || !teacherId || !title || exercises.length === 0) {
              return new Response(JSON.stringify({ error: "Aluno, professor, t\xEDtulo e pelo menos um exerc\xEDcio s\xE3o obrigat\xF3rios." }), {
                status: 400,
                headers: { ...corsHeaders, "Content-Type": "application/json" }
              });
            }
            const student = await env.DB.prepare(
              "SELECT id FROM users WHERE id = ? AND role = 'student' AND status = 'active'"
            ).bind(studentId).first();
            const teacher = await env.DB.prepare(
              "SELECT id FROM users WHERE id = ? AND role IN ('teacher', 'admin') AND status = 'active'"
            ).bind(teacherId).first();
            const workout = await env.DB.prepare(
              "SELECT id FROM workouts WHERE id = ?"
            ).bind(targetId).first();
            if (!student || !teacher || !workout) {
              return new Response(JSON.stringify({ error: "Ficha, aluno ou professor n\xE3o encontrado ou inativo." }), {
                status: 404,
                headers: { ...corsHeaders, "Content-Type": "application/json" }
              });
            }
            const normalizedExercises = exercises.map((exercise, index) => ({
              id: String(exercise.id || crypto.randomUUID()),
              name: String(exercise.name || "").trim(),
              sets: Number.parseInt(exercise.sets, 10) || null,
              reps: String(exercise.reps || "").trim() || null,
              restSeconds: parseRestSeconds(exercise.rest),
              videoUrl: String(exercise.video || "").trim() || null,
              sortOrder: index
            }));
            if (normalizedExercises.some((exercise) => !exercise.name)) {
              return new Response(JSON.stringify({ error: "Todos os exerc\xEDcios precisam ter um nome." }), {
                status: 400,
                headers: { ...corsHeaders, "Content-Type": "application/json" }
              });
            }
            const statements = [
              env.DB.prepare(
                "UPDATE workouts SET student_id = ?, teacher_id = ?, title = ?, training_day = ?, instructions = ? WHERE id = ?"
              ).bind(studentId, teacherId, title, String(patch.day || "").trim() || null, String(patch.notes || "").trim() || null, targetId),
              env.DB.prepare("DELETE FROM exercises WHERE workout_id = ?").bind(targetId)
            ];
            for (const exercise of normalizedExercises) {
              statements.push(env.DB.prepare(
                "INSERT INTO exercises (id, workout_id, name, sets, reps, rest_seconds, video_url, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
              ).bind(exercise.id, targetId, exercise.name, exercise.sets, exercise.reps, exercise.restSeconds, exercise.videoUrl, exercise.sortOrder));
            }
            statements.push(env.DB.prepare(
              "DELETE FROM workout_exercise_loads WHERE workout_id = ? AND (student_id <> ? OR exercise_id NOT IN (SELECT id FROM exercises WHERE workout_id = ?))"
            ).bind(targetId, studentId, targetId));
            await env.DB.batch(statements);
            return new Response(JSON.stringify({ success: true }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
          }
          return deny();
        }
        if (table === "users" && request.method === "DELETE" && targetId) {
          const confirmation = await request.json();
          const actorId = String(confirmation.actorId || "").trim();
          const password = String(confirmation.password || "");
          if (userActor.id !== actorId) {
            return new Response(JSON.stringify({ error: "A sess\xE3o n\xE3o corresponde \xE0 conta informada." }), {
              status: 403,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          if (!actorId || !password) {
            return new Response(JSON.stringify({ error: "Informe a senha para confirmar a exclus\xE3o." }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const actor = await env.DB.prepare(
            "SELECT id, role, password_hash FROM users WHERE id = ? AND status = 'active'"
          ).bind(actorId).first();
          if (!actor || !await verifyPassword(password, actor.password_hash)) {
            return new Response(JSON.stringify({ error: "Senha incorreta ou conta inativa." }), {
              status: 401,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const target = await env.DB.prepare(
            "SELECT id, role FROM users WHERE id = ? AND role = 'student'"
          ).bind(targetId).first();
          if (!target) {
            return new Response(JSON.stringify({ error: "Aluno n\xE3o encontrado." }), {
              status: 404,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const isSelfDeletion = actor.role === "student" && actor.id === target.id;
          const isAdminDeletion = actor.role === "admin" && actor.id !== target.id;
          if (!isSelfDeletion && !isAdminDeletion) {
            return new Response(JSON.stringify({ error: "Voc\xEA n\xE3o tem permiss\xE3o para excluir esta conta." }), {
              status: 403,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          const results = await env.DB.batch([
            env.DB.prepare("DELETE FROM purchases WHERE student_id = ?").bind(target.id),
            env.DB.prepare("DELETE FROM users WHERE id = ? AND role = 'student'").bind(target.id)
          ]);
          if (!results[1]?.meta?.changes) {
            return new Response(JSON.stringify({ error: "A conta n\xE3o foi exclu\xEDda. Atualize a lista e tente novamente." }), {
              status: 409,
              headers: { ...corsHeaders, "Content-Type": "application/json" }
            });
          }
          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        return deny();
      }
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error("Erro no Worker:", err.message);
      return new Response(JSON.stringify({ error: "Falha interna no servidor." }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }
  }
};
function bearerToken(request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer ([\da-f]{64})$/i);
  return match ? match[1] : null;
}
__name(bearerToken, "bearerToken");
async function hashSessionToken(token) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return toHex(new Uint8Array(digest));
}
__name(hashSessionToken, "hashSessionToken");
async function authenticatedUser(request, env) {
  const token = bearerToken(request);
  if (!token) return null;
  const tokenHash = await hashSessionToken(token);
  return env.DB.prepare(
    "SELECT u.id, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND u.status = 'active' AND datetime(s.expires_at) > datetime('now')"
  ).bind(tokenHash).first();
}
__name(authenticatedUser, "authenticatedUser");
function fromHex(value) {
  if (typeof value !== "string" || !/^(?:[\da-f]{2})+$/i.test(value)) return null;
  return Uint8Array.from(value.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
}
__name(fromHex, "fromHex");
function toHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(toHex, "toHex");
function parseMeasurement(value) {
  if (value === "" || value === null || value === void 0) return null;
  const parsed = Number.parseFloat(String(value).replace(",", "."));
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}
__name(parseMeasurement, "parseMeasurement");
function parseRestSeconds(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value);
  const match = text.match(/(\d+(?:[.,]\d+)?)/);
  if (!match) return null;
  const amount = Number(match[1].replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return Math.round(amount * (/min(?:uto)?s?\b/i.test(text) ? 60 : 1));
}
__name(parseRestSeconds, "parseRestSeconds");
function validMeasurement(value) {
  return value === null || Number.isFinite(value) && value > 0;
}
__name(validMeasurement, "validMeasurement");
function validBirthDate(value) {
  if (value === null) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = /* @__PURE__ */ new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value && value <= (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
}
__name(validBirthDate, "validBirthDate");
function validGrowthReferenceSex(value) {
  return value === null || value === "female" || value === "male";
}
__name(validGrowthReferenceSex, "validGrowthReferenceSex");
function storedHeightToMeters(value) {
  if (value === null || value === void 0) return "";
  return value > 3 ? value / 100 : value;
}
__name(storedHeightToMeters, "storedHeightToMeters");
async function verifyPassword(password, stored) {
  if (typeof stored !== "string") return false;
  const [algorithm, iterationText, saltText, hashText, ...extra] = stored.split("$");
  const iterations = Number(iterationText);
  const salt = fromHex(saltText);
  const expected = fromHex(hashText);
  if (algorithm !== "pbkdf2" || extra.length || !Number.isInteger(iterations) || iterations < 1 || iterations > 1e6 || !salt || salt.length < 16 || !expected || expected.length !== 32) {
    return false;
  }
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
  const actual = new Uint8Array(bits);
  return actual.every((byte, index) => byte === expected[index]);
}
__name(verifyPassword, "verifyPassword");
export {
  index_default as default
};
