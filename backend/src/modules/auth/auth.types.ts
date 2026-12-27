export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface JwtPayload {
  sub: string;
  role: UserRole;
  actorId: string;
  email: string;
  name?: string;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: JwtPayload;
    user: JwtPayload;
  }
}
