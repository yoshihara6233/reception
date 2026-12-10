#!/usr/bin/env python3
"""
本番 DB と migration のずれを見る (読み取りだけ・2026-12-11)。

本番は migration を 1 本ずつ `supabase db query` で手で入れる運用で、履歴 (schema_migrations) が
当てにならない。そのため「migration を全部当てた手元の DB」と「本番」の**カタログそのもの**を比べる。

比べるもの:
  - RLS のポリシー (public・storage): 名前・PERMISSIVE/RESTRICTIVE・対象のロール・操作・USING・WITH CHECK
  - public の表の RLS の有効・強制
  - SECURITY DEFINER の関数と search_path の固定
  - ストレージのバケットの公開・非公開 (手元に storage が無ければ本番の公開のバケットだけを出す)

使い方 (claude/monitor で):
  supabase start -x realtime,storage,imgproxy,inbucket,studio,vector,edge-runtime,functions,analytics,meta,auth,kong,rest
  supabase db reset --local --no-seed          # migration を当てる
  python3 scripts/policy-drift.py              # 本番は --linked (supabase/.temp/project-ref が要る)

差が無ければ 0、あれば 1 で終わる。本番へは SELECT しか投げない。
"""
import json
import re
import subprocess
import sys

QUERIES = {
    'policy': r"""
select schemaname||'.'||tablename||' :: '||policyname as k,
       permissive||' '||cmd||' to '||array_to_string(roles, ',') as head,
       regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') as using_,
       regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g') as check_
from pg_policies where schemaname in ('public', 'storage') order by 1""",
    'rls': r"""
select n.nspname||'.'||c.relname as k,
       case when c.relrowsecurity then 'on' else 'OFF' end || case when c.relforcerowsecurity then ' force' else '' end as v
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition order by 1""",
    'definer': r"""
select p.oid::regprocedure::text as k,
       coalesce(array_to_string(p.proconfig, ','), '(search_path 未固定)') as v
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prosecdef order by 1""",
}
BUCKETS = "select id as k, case when public then 'PUBLIC' else 'private' end as v from storage.buckets order by 1"


def run(target, sql):
    out = subprocess.run(['supabase', 'db', 'query', target, '-o', 'json', sql],
                         capture_output=True, text=True)
    txt = out.stdout
    if out.returncode != 0 or '[' not in txt:
        return None, (out.stderr or txt).strip().splitlines()[-1:] or ['(応答なし)']
    return json.loads(txt[txt.index('['):txt.rindex(']') + 1]), None


def to_map(rows, kind):
    if kind == 'policy':
        return {r['k']: f"{r['head']} | USING {r['using_'] or '-'} | CHECK {r['check_'] or '-'}" for r in rows}
    return {r['k']: r['v'] for r in rows}


def main():
    drift = 0
    for kind, sql in QUERIES.items():
        local, e1 = run('--local', sql)
        prod, e2 = run('--linked', sql)
        if e1 or e2:
            print(f'[{kind}] 取得できません: local={e1} prod={e2}')
            return 2
        lm, pm = to_map(local, kind), to_map(prod, kind)
        only_p = sorted(set(pm) - set(lm))
        only_l = sorted(set(lm) - set(pm))
        diff = sorted(k for k in set(lm) & set(pm) if lm[k] != pm[k])
        print(f'== {kind}: 本番 {len(pm)} / migration {len(lm)} / 本番にだけ {len(only_p)} / migration にだけ {len(only_l)} / 中身が違う {len(diff)}')
        for k in only_p:
            print(f'  + 本番にだけ  {k}\n      {pm[k]}')
        for k in only_l:
            print(f'  - 本番に無い  {k}\n      {lm[k]}')
        for k in diff:
            print(f'  ~ 違う        {k}\n      本番     : {pm[k]}\n      migration: {lm[k]}')
        drift += len(only_p) + len(only_l) + len(diff)

    prod_b, e = run('--linked', BUCKETS)
    local_b, _ = run('--local', BUCKETS)
    if prod_b is not None:
        pb = to_map(prod_b, 'b')
        lb = to_map(local_b, 'b') if local_b else {}
        pub = [k for k, v in pb.items() if v == 'PUBLIC']
        print(f'== bucket: 本番 {len(pb)} / 公開 {len(pub)} {pub}')
        for k in sorted(set(pb) & set(lb)):
            if pb[k] != lb[k]:
                print(f'  ~ 違う        {k} 本番 {pb[k]} / migration {lb[k]}')
                drift += 1
    return 1 if drift else 0


if __name__ == '__main__':
    sys.exit(main())
