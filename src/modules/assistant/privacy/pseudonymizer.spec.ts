import { Pseudonymizer, type PseudonymizerRules } from './pseudonymizer';

// Synthetic people and numbers only (G.1: never data from ../import/).
const RULES: PseudonymizerRules = {
  ownerNames: ['Ana María Rojas Prieto'],
  ownPhones: ['3001112233'],
  knownPeople: ['Carlos Pérez', 'Lucía Gómez Ruiz'],
};

describe('Pseudonymizer.text', () => {
  it.each([
    ['TRANSF A ANA MARIA ROJAS PRIETO', 'TRANSF A TITULAR'],
    // Bank truncation of the owner's name.
    ['PAGO INTERBANC ANA MARI', 'PAGO INTERBANC TITULAR'],
    ['ana maría rojas', 'TITULAR'],
    ['ABONO CARLOS PEREZ', 'ABONO PERSONA_1'],
    ['Lucía Gómez Ruiz me pagó', 'PERSONA_1 me pagó'],
    ['NEQUI 300 111 2233', 'NEQUI TEL_PROPIO_1'],
    ['Envío a +57 310-555-0000', 'Envío a TEL_1'],
    ['correo ana.r@example.com', 'correo EMAIL_1'],
    ['CTA 123456789012 REF', 'CTA NUMERO_1 REF'],
    ['TARJETA 4111 1111 1111 1111', 'TARJETA NUMERO_1'],
  ])('%s → %s', (input, expected) => {
    expect(new Pseudonymizer(RULES).text(input)).toBe(expected);
  });

  it('no toca montos, fechas cortas ni los últimos 4 de una tarjeta', () => {
    const text =
      'Compra 4.539.024 el 28/10/2026, tarjeta *1234, 3 cuotas de 120000';

    expect(new Pseudonymizer(RULES).text(text)).toBe(text);
  });

  it('la misma persona recibe la misma ficha en toda la conversación', () => {
    const first = new Pseudonymizer(RULES);
    expect(first.text('CARLOS PEREZ')).toBe('PERSONA_1');
    expect(first.text('Lucía Gómez Ruiz')).toBe('PERSONA_2');

    // A later turn starts from the stored table.
    const later = new Pseudonymizer(RULES, first.map);
    expect(later.text('carlos pérez y lucia gomez ruiz')).toBe(
      'PERSONA_1 y PERSONA_2',
    );
    expect(later.text('310 555 0001')).toBe('TEL_1');
  });

  it('reveal devuelve los valores reales para la web', () => {
    const pseudonymizer = new Pseudonymizer(RULES);
    const hidden = pseudonymizer.text(
      'CARLOS PEREZ pagó a ANA MARIA ROJAS PRIETO',
    );

    expect(hidden).toBe('PERSONA_1 pagó a TITULAR');
    expect(pseudonymizer.reveal('Según PERSONA_1 y TITULAR…')).toBe(
      'Según CARLOS PEREZ y ANA MARIA ROJAS PRIETO…',
    );
  });
});

describe('Pseudonymizer.value', () => {
  it('recorre el resultado de una herramienta sin tocar ids, fechas ni números', () => {
    const pseudonymizer = new Pseudonymizer(RULES);
    const result = pseudonymizer.value({
      id: 'cm123456789012345',
      transactionDate: '2026-10-28T15:00:00.000Z',
      amount: 1234567890,
      rows: [
        { description: 'TRANSF CARLOS PEREZ 3105550000', accountId: 'acc_1' },
      ],
      borrowerName: 'Lucía Gómez Ruiz',
    });

    expect(result).toEqual({
      id: 'cm123456789012345',
      transactionDate: '2026-10-28T15:00:00.000Z',
      amount: 1234567890,
      rows: [{ description: 'TRANSF PERSONA_1 TEL_1', accountId: 'acc_1' }],
      borrowerName: 'PERSONA_2',
    });
  });

  it('no sale ningún nombre ni teléfono conocido', () => {
    const pseudonymizer = new Pseudonymizer(RULES);
    const serialized = JSON.stringify(
      pseudonymizer.value({
        a: 'ANA MARIA ROJAS PRIETO',
        b: 'ana mari',
        c: ['Carlos Pérez', 'LUCIA GOMEZ RUIZ'],
        d: 'tel 3001112233 / 300-111-2233 / +573001112233',
        e: { note: 'ana.r@example.com' },
      }),
    );

    for (const leaked of [
      'ANA',
      'ana',
      'Carlos',
      'LUCIA',
      '3001112233',
      '2233',
      'example.com',
    ]) {
      expect(serialized).not.toContain(leaked);
    }
  });
});
