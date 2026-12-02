import { sportsSkills } from '../src/assistants/sports';
import { ToolExecutor } from '../src/services/ToolExecutor';
it('dbg', async () => {
  const skill = sportsSkills.find(s => s.id === 'sports-tactical-roster-evaluator')!;
  const executor = new ToolExecutor(new Map([[skill.id, skill]]));
  const out: any = await executor.execute(skill, { entity: 'Lakers', opponent: 'Celtics' });
  console.log(JSON.stringify(out, null, 2).slice(0, 4000));
});
