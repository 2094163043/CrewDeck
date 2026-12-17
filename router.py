"""CrewDeck 蓝绿路由入口。"""
import os

import uvicorn

from modules.edge_router import create_router


app = create_router()

if __name__ == '__main__':
    uvicorn.run(app, host=os.environ.get('HUB_ROUTER_HOST', '127.0.0.1'),
                port=int(os.environ.get('HUB_ROUTER_PORT', '18880')), proxy_headers=False,
                ws='websockets-sansio', ws_max_size=64 * 1024 * 1024)
