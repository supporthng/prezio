-- La prueba gratis pasa de 30 a 15 días en todos los sistemas de Onetech.
alter table public.plataforma_ajustes alter column dias_prueba set default 15;
update public.plataforma_ajustes set dias_prueba = 15 where dias_prueba = 30;
