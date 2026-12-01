-- City trips (1 Dec): a ride between two addresses, not to or from an airport. On its own so the new value is
-- committed before 20261201000042 uses it.
alter type public.journey_direction add value if not exists 'city';
