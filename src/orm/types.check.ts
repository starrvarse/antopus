// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { Antopus, t } from '../index.js';

type IsAny<T> = 0 extends 1 & T ? true : false;
type Expect<T extends true> = T;
type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;

const orm = new Antopus(':memory:').orm({
  User: { id: t.id(), email: t.string().unique(), name: t.string().optional(), posts: t.hasMany('Post'), team: t.belongsTo('Team').optional() },
  Post: { id: t.id(), title: t.string(), author: t.belongsTo('User') },
  Team: { id: t.uuid(), name: t.string(), members: t.hasMany('User') },
});

async function probe() {
  const u = await orm.user.findUniqueOrThrow({ where: { id: 1 }, include: { posts: true, team: true } });
  type U = typeof u;
  type _1 = Expect<Equal<IsAny<U>, false>>;
  type _2 = Expect<Equal<U['email'], string>>;
  type _3 = Expect<Equal<U['name'], string | null>>;
  type _4 = Expect<Equal<U['teamId'], string | null>>;
  type _5 = Expect<Equal<U['posts'][number]['authorId'], number>>;
  type _6 = Expect<Equal<U['team'], { id: string; name: string } | null>>;
  const p = await orm.post.findMany({ select: { title: true, author: { select: { email: true } } } });
  type _7 = Expect<Equal<(typeof p)[number], { title: string; author: { email: string } }>>;
  const g = await orm.post.aggregate({ _count: true, _max: { id: true } });
  type _8 = Expect<Equal<typeof g, { _count: number; _max: { id: number | null } }>>;
}
void probe;

// Encrypted fields read back as their plain type; password fields can be written, never read
const secure = new Antopus(':memory:').orm({
  Account: {
    id: t.id(),
    email: t.string().unique(),
    phone: t.string().encrypted({ lookup: true }).optional(),
    card: t.json<{ number: string }>().encrypted(),
    password: t.password(),
    pin: t.password().optional(),
  },
});

async function probeSecure() {
  const a = await secure.account.create({ data: { email: 'a@x.io', card: { number: '4111' }, password: 'pw' } });
  type A = typeof a;
  type _1 = Expect<Equal<A, { id: number; email: string; phone: string | null; card: { number: string } }>>;
  type _2 = Expect<Equal<'password' extends keyof A ? true : false, false>>;
  await secure.account.update({ where: { id: 1 }, data: { password: 'new', pin: null, phone: '555' } });
  await secure.account.findMany({ where: { phone: '555' } });
  const ok: boolean = await secure.account.verifyPassword({ email: 'a@x.io' }, 'pw');
  void ok;
  // @ts-expect-error a password is required on create
  await secure.account.create({ data: { email: 'a@x.io', card: { number: '4111' } } });
  // @ts-expect-error a password is not a number
  await secure.account.create({ data: { email: 'a@x.io', card: { number: '4111' }, password: 5 } });
  // Selecting, filtering or sorting on a password is refused when the query runs (like any
  // unknown field in select/where/orderBy, the types do not catch it); even if asked for, it
  // is not in the result type
  const picked = await secure.account.findMany({ select: { email: true, password: true } as { email: true } });
  type _3 = Expect<Equal<(typeof picked)[number], { email: string }>>;
  // @ts-expect-error the encrypted value keeps its type
  await secure.account.create({ data: { email: 'a@x.io', card: { number: 4111 }, password: 'pw' } });
}
void probeSecure;
