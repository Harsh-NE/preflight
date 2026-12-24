// next-auth's destructured export, which the scanner cannot open
function NextAuth(_c: unknown) {
  return { auth: async () => ({ user: { id: "u", type: "guest" } }), signIn: async () => {} };
}
export const { auth, signIn } = NextAuth({});
