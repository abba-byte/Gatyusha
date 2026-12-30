import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseFinishIntent,finishIntentResultText} from '../src/domains/activity/projector.ts';

test('finish_intent result text uses outcome and accepted summary instead of empty-output fallback',()=>{
  const args={outcome:'partial',summary:'已保存进度并交接下一步'};
  const result={content:[{type:'text',text:JSON.stringify({finishing:true,outcome:'partial',message:'未完成状态与交接已保存；规划者将决定续作或等待，本轮执行到此结束。'})}]};
  const finish=parseFinishIntent(args,result);
  assert.deepEqual(finish,{outcome:'partial',summary:'已保存进度并交接下一步',message:'未完成状态与交接已保存；规划者将决定续作或等待，本轮执行到此结束。'});
  assert.equal(finishIntentResultText(finish),'意图已结束（partial）：已保存进度并交接下一步');
  assert.doesNotMatch(finishIntentResultText(finish),/无文本输出/);
});

test('finish_intent parser accepts string args and falls back to tool result message',()=>{
  const finish=parseFinishIntent('{"outcome":"blocked"}',JSON.stringify({finishing:true,outcome:'blocked',message:'缺少前置条件'}));
  assert.equal(finish.outcome,'blocked');
  assert.equal(finish.message,'缺少前置条件');
  assert.equal(finishIntentResultText(finish),'意图已结束（blocked）：缺少前置条件');
});
