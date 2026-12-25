export const catalogue = {
  efforts: ['low', 'medium', 'high'],
  models: [
    {
      name: 'gpt-5.5',
      label: 'GPT 5.5',
      context: 1050000,
      efforts: ['low', 'medium', 'high'],
    },
    { name: 'gpt-4.1', label: 'GPT 4.1', efforts: [] },
    {
      name: 'restricted',
      label: 'Restricted',
      disabledReason: 'Unavailable on this plan',
    },
  ],
};
