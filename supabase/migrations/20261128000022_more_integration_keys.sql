-- SoyTuTaxi · Keys for Google address check, AviationStack flights and Sofía on a Fish Audio agent (Clara's voice).
insert into app.secret_names (name, label) values
  ('GOOGLE_MAPS_API_KEY',   'Google Maps · API key (Geocoding + Places)'),
  ('AVIATIONSTACK_API_KEY', 'Vuelos · AviationStack API key'),
  ('FISH_AUDIO_API_KEY',    'Fish Audio · API key (agente de voz de Sofía)')
on conflict (name) do nothing;
