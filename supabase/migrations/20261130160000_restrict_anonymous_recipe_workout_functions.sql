begin;

alter policy "Read eligible Cook Together recipes"
on public.recipes
to authenticated;

alter policy "Restrict Cook Together recipe reads to Pro or weekly assignment"
on public.recipes
to authenticated;

create policy "Guests cannot read Cook Together recipes"
on public.recipes
as restrictive
for select
to anon
using (cook_together is not true);

revoke execute
on function public.can_access_cook_together_recipe(uuid)
from public, anon;

revoke execute
on function public.current_user_has_pro_workout_access()
from public, anon;

grant execute
on function public.can_access_cook_together_recipe(uuid)
to authenticated, service_role;

grant execute
on function public.current_user_has_pro_workout_access()
to authenticated, service_role;

commit;
