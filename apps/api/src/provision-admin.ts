import { randomBytes } from "node:crypto";
import { PgAdminAuthRbacService, ROLE_PERMISSION_MATRIX, SEEDED_ADMIN_ACCOUNTS } from "@super-ecommerce/core";
import { PgPool, runMigrations } from "@super-ecommerce/db";

async function main() {
  const email = process.env["SUPER_BOOTSTRAP_ADMIN_EMAIL"]?.trim().toLowerCase() ?? "";
  const passwordPlain = process.env["SUPER_BOOTSTRAP_ADMIN_PASSWORD"] ?? "";
  if (process.env["SUPER_PG_USE_WIRE"] !== "1") throw new Error("Provisioning requires a PostgreSQL connection");
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254 || SEEDED_ADMIN_ACCOUNTS.some((entry) => entry.email === email)) {
    throw new Error("SUPER_BOOTSTRAP_ADMIN_EMAIL must be a non-demo administrator email");
  }
  if (passwordPlain.length < 16 || passwordPlain.length > 1024) {
    throw new Error("SUPER_BOOTSTRAP_ADMIN_PASSWORD must contain between 16 and 1024 characters");
  }

  const pool = PgPool.fromEnv();
  try {
    await runMigrations(pool);
    const auth = new PgAdminAuthRbacService(pool, { signingSecret: randomBytes(32).toString("hex") });
    if ((await auth.listUsers()).some((entry) => entry.email === email)) throw new Error("Administrator already exists; no password was changed");
    if (!(await auth.listRoles()).some((role) => role.roleSlug === "SUPER_ADMIN")) {
      await auth.createOrUpdateRole({
        roleSlug: "SUPER_ADMIN", displayName: "Super Administrator", isSystem: true,
        permissions: ROLE_PERMISSION_MATRIX.SUPER_ADMIN,
      });
    }
    await auth.createAdminUser({ email, passwordPlain, displayName: "Administrator", roleSlug: "SUPER_ADMIN" });
    process.stdout.write("Production administrator created.\n");
  } finally {
    await pool.close();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Administrator provisioning failed"}\n`);
  process.exitCode = 1;
});
