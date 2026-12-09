-- Seed q_id_card and its 5 ordered steps when Tax Office NPCs are present.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.npcs WHERE id = 'npc_tax_clerk_marcus') THEN
    INSERT INTO public.quests (id, title, required_level, npc_id, rewards)
    VALUES (
      'q_id_card',
      'Get Your ID Card',
      'A1',
      'npc_tax_clerk_marcus',
      '{"xp": 0, "coins": 0}'::jsonb
    )
    ON CONFLICT (id) DO UPDATE SET
      title = excluded.title,
      required_level = excluded.required_level,
      npc_id = excluded.npc_id,
      rewards = excluded.rewards;

    INSERT INTO public.quest_steps (quest_id, id, step_order, description, done_when)
    VALUES
      ('q_id_card', 'id_card_visit', 1, 'Visit the Tax Office', '{"intent": "visit_tax_office"}'::jsonb),
      ('q_id_card', 'id_card_ask', 2, 'Ask the clerk about getting an ID card', '{"intent": "ask_id_card"}'::jsonb),
      ('q_id_card', 'id_card_apply', 3, 'Complete the ID card application', '{"intent": "apply_id_card"}'::jsonb),
      ('q_id_card', 'id_card_confirm', 4, 'Confirm your ID card details', '{"intent": "confirm_id_card_application"}'::jsonb),
      ('q_id_card', 'id_card_receive', 5, 'Receive your issued ID card', '{"intent": "receive_id_card"}'::jsonb)
    ON CONFLICT (quest_id, id) DO UPDATE SET
      step_order = excluded.step_order,
      description = excluded.description,
      done_when = excluded.done_when;
  END IF;
END $$;
