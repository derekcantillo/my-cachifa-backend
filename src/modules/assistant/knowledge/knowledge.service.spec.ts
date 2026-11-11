import {
  KNOWLEDGE_TOPICS,
  KnowledgeService,
  parseKnowledgeDoc,
} from './knowledge.service';

describe('KnowledgeService', () => {
  const service = new KnowledgeService();

  it('trae todos los temas, sin datos personales', () => {
    for (const topic of KNOWLEDGE_TOPICS) {
      const doc = service.read(topic);
      expect(doc?.body.length).toBeGreaterThan(50);
      // Rules only: no amounts, phone numbers or account numbers.
      expect(doc?.body).not.toMatch(/\d{1,3}(\.\d{3}){1,}|\d{7,}/);
    }
  });

  it('los cortos van siempre en el prompt; los demás bajo demanda', () => {
    const block = service.alwaysBlock();
    expect(block).toContain('## Períodos financieros');
    expect(block).toContain('## Transferencias entre cuentas propias');
    expect(block).not.toContain('## Planes de cuotas');
    expect(service.onDemandTopics()).toEqual([
      'cuotas',
      'ledger',
      'presupuesto',
      'tarjetas',
    ]);
  });

  it('exige el encabezado', () => {
    expect(() => parseKnowledgeDoc('x.md', 'sin encabezado')).toThrow(
      /front matter/,
    );
  });
});
