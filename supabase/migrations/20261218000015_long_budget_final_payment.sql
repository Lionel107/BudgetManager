-- Paiement en plusieurs fois dont le total n'est pas un multiple de l'échéance
-- (1 000 € à 300 €/mois = 3 × 300 € puis 100 €) : la dernière échéance, plus petite,
-- est une seconde charge fixe d'un seul prélèvement, rattachée ici.
alter table public.long_budgets
    add column if not exists final_recurring_id bigint references public.recurring_transactions(id) on delete set null;
