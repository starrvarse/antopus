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
