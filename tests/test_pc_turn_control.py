import asyncio
import json
import time

from modules.db import HubDatabase
from modules.pc_bridge import PCBridgeManager


def test_mode_b_fifo_without_browser(tmp_path):
    async def scenario():
        bridge = PCBridgeManager(HubDatabase(tmp_path/'db'), None)
        bridge.upsert_synced_sessions('pc','电脑','', [dict(engine='codex',native_session_id='fixture',messages=[])])
        sid = 'pc:pc:codex:fixture'
        incoming = asyncio.Queue()
        outgoing = asyncio.Queue()
        class Agent:
            async def accept(self): pass
            async def receive_text(self): return json.dumps(await incoming.get())
            async def send_json(self, msg):
                await outgoing.put(msg)
                if 'req_id' in msg:
                    incoming.put_nowait(dict(type='rpc_reply',req_id=msg['req_id'],ok=True))
        task = asyncio.create_task(bridge.handle_agent_ws(Agent(),'127.0.0.1'))
        try:
            async with asyncio.timeout(4):
                incoming.put_nowait(dict(type='hello',host_id='pc',mode='B',mode_b_expires_at=time.time()+100))
                assert (await outgoing.get())['type']=='hello_ack'
                result=await bridge.send_pc_turn(sid,'start',user_text='开始')
                first=(await outgoing.get())['run_id']
                assert not result['session']['supports_steer']
                for text in ('第一条','第二条'):
                    assert (await bridge.send_pc_turn(sid,'queue',user_text=text))['queued']
                assert outgoing.empty() and len(bridge.get_session_detail(sid)['messages'])==2
                done = dict(type='pc_turn_done',session_id=sid,run_id=first,content='完成')
                incoming.put_nowait(done)
                second = await outgoing.get()
                assert second['text']=='第一条' and second['run_id']!=first
                incoming.put_nowait(done)
                await asyncio.sleep(0)
                assert bridge.queue_state(sid)['active_turn_id']==second['run_id'] and outgoing.empty()
                await bridge.stop_pc_exec_turn(sid)
                assert (await outgoing.get())['type']=='rpc_stop_turn'
                incoming.put_nowait(dict(done,run_id=second['run_id']))
                while bridge.queue_state(sid)['active_turn_id']:
                    await asyncio.sleep(0)
                detail=bridge.get_session_detail(sid)
                assert detail['session']['queue_paused'] and detail['messages'][-1]['status']=='cancelled'
                assert [i['text'] for i in detail['session']['queued_turns']]==['第二条'] and outgoing.empty()
        finally:
            task.cancel();await asyncio.gather(task,return_exceptions=True)
    asyncio.run(scenario())
