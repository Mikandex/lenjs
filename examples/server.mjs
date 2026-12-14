import { LenJS } from 'lenapijs';

const app = new LenJS();

app.get('/', function () {
  return { message: 'Hello from LenJS!' };
});

app.get('/users/:id', function (req) {
  return { id: req.params.id };
});

app.listen(3000);
