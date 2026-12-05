-- ============================================================================
-- Refonte mobile (déc. 2026) : copilote unique avec clé Gemini côté serveur.
--
--   A) ai_usage + consume_ai_quota() : quota de messages IA par utilisateur et
--      par jour (la clé Gemini est désormais celle du projet, il faut en
--      maîtriser le coût).
--   B) objectives.saved_amount : argent déjà mis de côté pour un objectif
--      d'épargne (affichage « 600 / 1 500 € » sur mobile).
--
-- Ré-exécutable sans risque.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- A) Quota IA
-- ---------------------------------------------------------------------------
create table if not exists public.ai_usage (
    user_id uuid    not null default auth.uid() references auth.users(id) on delete cascade,
    day     date    not null default current_date,
    count   integer not null default 0,
    primary key (user_id, day)
);

-- RLS : l'utilisateur peut LIRE son compteur, jamais l'écrire directement
-- (sinon il pourrait se remettre à zéro). Seule la fonction ci-dessous écrit.
alter table public.ai_usage enable row level security;
drop policy if exists owner_read on public.ai_usage;
create policy owner_read on public.ai_usage
    for select using (user_id = auth.uid());

-- Consomme 1 message du quota du jour. Renvoie le nombre de messages restants
-- APRÈS consommation, ou -1 si le quota est déjà épuisé (rien n'est consommé).
-- SECURITY DEFINER : écrit malgré l'absence de politique d'écriture, mais
-- uniquement la ligne de l'utilisateur appelant (auth.uid()).
create or replace function public.consume_ai_quota(p_limit integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
    v_uid   uuid := auth.uid();
    v_count integer;
begin
    if v_uid is null then
        raise exception 'Non authentifié';
    end if;

    insert into public.ai_usage (user_id, day, count)
    values (v_uid, current_date, 1)
    on conflict (user_id, day) do update
        set count = public.ai_usage.count + 1
        where public.ai_usage.count < p_limit
    returning count into v_count;

    -- Aucune ligne renvoyée = la condition WHERE a bloqué : quota épuisé.
    if v_count is null then
        return -1;
    end if;
    return p_limit - v_count;
end;
$$;

revoke all on function public.consume_ai_quota(integer) from public, anon;
grant execute on function public.consume_ai_quota(integer) to authenticated;

-- ---------------------------------------------------------------------------
-- B) Montant déjà épargné pour un objectif
-- ---------------------------------------------------------------------------
alter table public.objectives
    add column if not exists saved_amount numeric(15, 2) not null default 0;
