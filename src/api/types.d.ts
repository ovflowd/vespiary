import type { Auth } from "./auth/guard.js";

declare module "fastify" {
  interface FastifyRequest {
    auth: Auth | null;
    isSocket: boolean;
  }
}
